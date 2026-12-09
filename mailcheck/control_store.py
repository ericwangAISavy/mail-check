"""Owner/admin identities and workspace registry, separate from business SQLite."""
from __future__ import annotations
from contextlib import contextmanager
import hashlib
import hmac
from pathlib import Path
import re
import secrets
import sqlite3
import threading
import time

from .maintenance import shared_writer, connect_database
from .web.auth import AuthStore, _password, _record
from .workspaces import provision, initialize_database

SCHEMA='''
CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,root TEXT,enabled INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,username TEXT NOT NULL UNIQUE,workspace_id TEXT NOT NULL REFERENCES workspaces(id),owner INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,salt TEXT,hash TEXT,version TEXT NOT NULL,must_change INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX IF NOT EXISTS one_owner ON users(owner) WHERE owner=1;
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),workspace_id TEXT NOT NULL REFERENCES workspaces(id),version TEXT NOT NULL,owner_version TEXT,expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,at REAL NOT NULL,actor INTEGER,action TEXT NOT NULL,target TEXT NOT NULL);
'''
from .interview_feedback import SCHEMA as FEEDBACK_SCHEMA
SCHEMA+=FEEDBACK_SCHEMA
from .teams import SCHEMA as TEAMS_SCHEMA
SCHEMA+=TEAMS_SCHEMA


class RevokedSession(PermissionError):
    pass


class ControlStore:
    @shared_writer
    def __init__(self, root: Path, legacy_auth: AuthStore, max_workspaces=4):
        self.root=root.resolve()
        self.root.mkdir(mode=0o700,parents=True,exist_ok=True)
        self.path=self.root/'control.db'
        self.legacy_auth=legacy_auth
        self.max_workspaces=max_workspaces
        self._lock=threading.RLock()
        self._attempts={}
        self._presence={}  # Ephemeral browser activity; never business data.
        with self.connect() as conn:
            # Session readers must remain available while admin writes commit.
            conn.execute("PRAGMA journal_mode=WAL")
            from .avatars import SCHEMA as AVATAR_SCHEMA
            conn.executescript(SCHEMA + AVATAR_SCHEMA)
            if 'removed_at' not in {r[1] for r in conn.execute('PRAGMA table_info(users)')}:
                conn.execute('ALTER TABLE users ADD COLUMN removed_at REAL')
            if 'job_links_access' not in {r[1] for r in conn.execute('PRAGMA table_info(users)')}:
                conn.execute('ALTER TABLE users ADD COLUMN job_links_access INTEGER NOT NULL DEFAULT 0')
            conn.execute("INSERT OR IGNORE INTO workspaces VALUES('legacy','Original workspace',NULL,1)")
            conn.execute("INSERT OR IGNORE INTO users(id,username,workspace_id,owner,version,must_change) VALUES(1,'owner','legacy',1,?,0)",(secrets.token_hex(16),))
        self.path.chmod(0o600)
        self.dummy=_record(secrets.token_urlsafe(24))

    @contextmanager
    def connect(self):
        # Bound contention below the gateway's authentication deadline so stalled
        # SQLite operations cannot accumulate across the request thread pool.
        conn=connect_database(self.path,timeout=1)
        try:
            conn.row_factory=sqlite3.Row
            conn.execute('PRAGMA foreign_keys=ON')
            with conn:yield conn
        finally:conn.close()

    def audit(self,conn,actor,action,target):
        conn.execute('INSERT INTO audit(at,actor,action,target) VALUES(?,?,?,?)',(time.time(),actor,action,str(target)))

    def _owner_version(self):
        if not self.legacy_auth.path().is_file():
            from .web.auth import AuthFileError
            raise AuthFileError('Original owner authentication is unavailable.')
        return self.legacy_auth._load()['users']['admin']['version']

    def _identity(self,conn,row):
        workspace=conn.execute('SELECT * FROM workspaces WHERE id=?',(row['selected_workspace'],)).fetchone()
        user=conn.execute('SELECT * FROM users WHERE id=?',(row['user_id'],)).fetchone()
        if not user or not workspace or not user['enabled'] or not workspace['enabled'] or row['expires']<=time.time() or row['version']!=user['version']:return None
        if not user['owner'] and user['workspace_id']!=workspace['id']:return None
        if user['owner'] and row['owner_version']!=self._owner_version():return None
        return {'role':'admin','user_id':user['id'],'username':user['username'],'is_owner':bool(user['owner']),
                'job_links_access':bool(user['owner'] or user['job_links_access']),
                'workspace_id':workspace['id'],'workspace_name':workspace['name'],'must_change_password':bool(user['must_change'])}

    def identity(self,token):
        if not token or len(token)>128:return None
        with self.connect() as conn:
            row=conn.execute('SELECT *,workspace_id AS selected_workspace FROM sessions WHERE token_hash=?',(hashlib.sha256(token.encode()).hexdigest(),)).fetchone()
            return self._identity(conn,row) if row else None

    def require_session(self,conn,token,*,owner=False,workspace=None):
        # Call under BEGIN IMMEDIATE for mutations: a password reset/logout
        # cannot race between this validation and the protected write.
        digest=hashlib.sha256(token.encode()).hexdigest() if isinstance(token,str) and len(token)<=128 else None
        return self._require_session_hash(conn,digest,owner=owner,workspace=workspace)

    def _require_session_hash(self,conn,digest,*,owner=False,workspace=None):
        row=None
        if isinstance(digest,str) and re.fullmatch(r'[0-9a-f]{64}',digest):
            row=conn.execute('SELECT *,workspace_id AS selected_workspace FROM sessions WHERE token_hash=?',(digest,)).fetchone()
        identity=self._identity(conn,row) if row else None
        if not identity or workspace is not None and identity['workspace_id']!=workspace:
            raise RevokedSession('Your session changed. Sign in again.')
        if owner and not identity['is_owner']:raise PermissionError('Owner access required.')
        return identity

    def validate_dispatch(self,token,workspace,*,read_only=False):
        with self.connect() as conn:
            # Read dispatch needs a consistent snapshot, but no writer slot.
            # Mutating dispatch retains serialization with session revocation.
            conn.execute('BEGIN' if read_only else 'BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=workspace)
            if identity['must_change_password']:raise RevokedSession('Change your temporary password before continuing.')
            return identity

    def validate_dispatch_hash(self,token_hash,workspace,*,read_only=False):
        """validate_dispatch for queued work that stores only the session's hash."""
        with self.connect() as conn:
            conn.execute('BEGIN' if read_only else 'BEGIN IMMEDIATE')
            identity=self._require_session_hash(conn,token_hash,workspace=workspace)
            if identity['must_change_password']:raise RevokedSession('Change your temporary password before continuing.')
            return identity

    def _session(self,conn,user,workspace=None):
        token=secrets.token_urlsafe(48)
        conn.execute('DELETE FROM sessions WHERE expires<=?',(time.time(),))
        conn.execute('INSERT INTO sessions VALUES(?,?,?,?,?,?)',(hashlib.sha256(token.encode()).hexdigest(),user['id'],workspace or user['workspace_id'],user['version'],self._owner_version() if user['owner'] else None,time.time()+43200))
        return token

    def login(self,username,password,address):
        now=time.time()
        with self._lock:
            self._attempts={k:[t for t in v if t>now-60] for k,v in self._attempts.items() if v and v[-1]>now-60}
            attempts=self._attempts.setdefault(address,[])
            if len(attempts)>=10 or len(self._attempts)>10000:raise ValueError('Too many sign-in attempts. Try again in a minute.')
            attempts.append(now)
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            user=conn.execute('SELECT * FROM users WHERE username=?',(username.strip().casefold(),)).fetchone()
            known=bool(user and user['enabled'])
            if known and user['owner']:
                self._owner_version()
                token,limited=self.legacy_auth.login('admin',password,address)
                correct=bool(token)
            else:
                record=user if known and user['hash'] else self.dummy
                correct=hmac.compare_digest(_password(password,record['salt']),record['hash'])
            workspace=conn.execute('SELECT enabled FROM workspaces WHERE id=?',(user['workspace_id'],)).fetchone() if user else None
            if not known or not correct or not workspace or not workspace['enabled']:return None
            token=self._session(conn,user)
            self.audit(conn,user['id'],'login',user['workspace_id'])
        # A successful low-privilege login must not replenish the shared
        # address budget for guesses against other accounts.
        with self._lock:
            attempts = self._attempts.get(address, [])
            if now in attempts:attempts.remove(now)
        return token

    def logout(self,token):
        if token:
            with self.connect() as conn:conn.execute('DELETE FROM sessions WHERE token_hash=?',(hashlib.sha256(token.encode()).hexdigest(),))
            with self._lock:self._presence.pop(hashlib.sha256(token.encode()).hexdigest(),None)

    def record_presence(self,token):
        if not self.identity(token):raise RevokedSession('Sign in to continue.')
        key=hashlib.sha256(token.encode()).hexdigest()
        with self._lock:self._presence[key]=time.monotonic()

    def online_admin_ids(self):
        now=time.monotonic()
        with self._lock:
            self._presence={key:seen for key,seen in self._presence.items() if 0<=now-seen<90}
            active=set(self._presence)
        if not active:return set()
        online=set()
        with self.connect() as conn:
            rows=conn.execute('SELECT *,workspace_id AS selected_workspace FROM sessions WHERE expires>?',(time.time(),)).fetchall()
            for row in rows:
                if row['token_hash'] in active and self._identity(conn,row):online.add(row['user_id'])
        return online

    def list_admins(self):
        with self.connect() as conn:
            return [dict(r) for r in conn.execute('SELECT u.id,u.username,u.owner,u.enabled,u.must_change,CASE WHEN u.owner=1 THEN 1 ELSE u.job_links_access END AS job_links_access,w.id AS workspace_id,w.name AS workspace_name FROM users u JOIN workspaces w ON w.id=u.workspace_id WHERE u.removed_at IS NULL ORDER BY u.owner DESC,u.username')]

    def workspace(self,wid):
        with self.connect() as conn:
            row=conn.execute('SELECT * FROM workspaces WHERE id=? AND enabled=1',(wid,)).fetchone()
            if not row:raise ValueError('Workspace is disabled or unavailable.')
            return dict(row)

    def enabled_workspaces(self):
        with self.connect() as conn:return [dict(r) for r in conn.execute('SELECT * FROM workspaces WHERE enabled=1')]

    def workspace_for_user(self,user_id):
        with self.connect() as conn:
            row=conn.execute('SELECT workspace_id FROM users WHERE id=? AND removed_at IS NULL',(user_id,)).fetchone()
            if not row:raise LookupError('Admin not found.')
            return row['workspace_id']

    def create_admin(self,token,username,name,password,*,expected_workspace=None):
        username=username.strip().casefold()
        if not re.fullmatch(r'[a-z][a-z0-9_.-]{2,63}',username) or username in ('owner','admin'):raise ValueError('Choose a unique username of 3–64 letters, digits, dots, underscores or hyphens; start with a letter.')
        if not name.strip() or len(name)>100:raise ValueError('Enter a workspace name of 1–100 characters.')
        self.validate_password(password)
        record=_record(password)
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            actor=self.require_session(conn,token,owner=True,workspace=expected_workspace)['user_id']
            if conn.execute('SELECT COUNT(*) FROM workspaces WHERE enabled=1').fetchone()[0]>=self.max_workspaces:raise ValueError('Workspace capacity reached. Increase --max-workspaces or suspend another workspace.')
            if conn.execute('SELECT 1 FROM users WHERE username=?',(username,)).fetchone():raise ValueError('That username is already in use.')
            wid=secrets.token_hex(16)
            path=provision(self.root/'workspaces',wid)
            initialize_database(path)
            conn.execute('INSERT INTO workspaces VALUES(?,?,?,1)',(wid,name.strip(),str(path)))
            cur=conn.execute('INSERT INTO users(username,workspace_id,salt,hash,version) VALUES(?,?,?,?,?)',(username,wid,record['salt'],record['hash'],record['version']))
            self.audit(conn,actor,'create-admin',cur.lastrowid)
            return wid

    @staticmethod
    def validate_password(password):
        if not 12<=len(password)<=256:raise ValueError('Use a password of 12–256 characters.')

    def update_admin(self,token,user_id,*,enabled=None,password=None,job_links_access=None,expected_workspace=None):
        if password is not None:self.validate_password(password)
        if job_links_access is not None and type(job_links_access) is not bool:raise ValueError('Choose whether Job links access is enabled.')
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            actor=self.require_session(conn,token,owner=True,workspace=expected_workspace)['user_id']
            user=conn.execute('SELECT * FROM users WHERE id=? AND removed_at IS NULL',(user_id,)).fetchone()
            if not user or user['owner']:raise ValueError('The owner cannot be reset or disabled here.')
            if enabled is True and not user['enabled'] and conn.execute('SELECT COUNT(*) FROM workspaces WHERE enabled=1').fetchone()[0]>=self.max_workspaces:raise ValueError('Workspace capacity reached.')
            if enabled is not None:
                conn.execute('UPDATE users SET enabled=?,version=? WHERE id=?',(int(enabled),secrets.token_hex(16),user_id))
                conn.execute('UPDATE workspaces SET enabled=? WHERE id=?',(int(enabled),user['workspace_id']))
            if password is not None:
                record=_record(password)
                conn.execute('UPDATE users SET salt=?,hash=?,version=?,must_change=1 WHERE id=?',(record['salt'],record['hash'],record['version'],user_id))
            if job_links_access is not None:
                conn.execute('UPDATE users SET job_links_access=? WHERE id=?',(int(job_links_access),user_id))
                self.audit(conn,actor,'grant-job-links' if job_links_access else 'revoke-job-links',user_id)
            if enabled is not None or password is not None:
                conn.execute('DELETE FROM sessions WHERE user_id=? OR workspace_id=?',(user_id,user['workspace_id']))
            self.audit(conn,actor,'update-admin',user_id)
            return user['workspace_id']

    def remove_admin(self,token,user_id,username,*,expected_workspace=None):
        """Retire an admin permanently; retain its workspace files for offline recovery.

        Tombstones preserve audit identities and never recycle a workspace or user ID.
        Reusing a released username provisions a completely separate empty workspace.
        """
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            actor=self.require_session(conn,token,owner=True,workspace=expected_workspace)
            user=conn.execute('SELECT * FROM users WHERE id=? AND removed_at IS NULL',(user_id,)).fetchone()
            if not user:raise ValueError('Admin workspace is already removed or unavailable.')
            if user['owner']:raise ValueError('The original owner workspace cannot be removed.')
            if user['username']!=username:raise ValueError('Workspace confirmation does not match the admin username.')
            wid=user['workspace_id']
            if actor['workspace_id']==wid:raise ValueError('Switch to your own workspace before removing this workspace.')
            conn.execute('UPDATE users SET username=?,enabled=0,salt=NULL,hash=NULL,version=?,removed_at=? WHERE id=?',
                         (f'__removed__{user_id}_{secrets.token_hex(16)}',secrets.token_hex(16),time.time(),user_id))
            conn.execute('UPDATE workspaces SET enabled=0 WHERE id=?',(wid,))
            conn.execute('DELETE FROM sessions WHERE user_id=? OR workspace_id=?',(user_id,wid))
            conn.execute("DELETE FROM account_avatars WHERE role='admin' AND account_id=?", (user_id,))
            # Standalone ControlStore users may not have bidder tables yet.
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bidder_logins'").fetchone():
                conn.execute("DELETE FROM account_avatars WHERE role='bidder' AND account_id IN (SELECT id FROM bidder_logins WHERE workspace_id=?)", (wid,))
                conn.execute('DELETE FROM bidder_sessions WHERE login_id IN (SELECT id FROM bidder_logins WHERE workspace_id=?)',(wid,))
                conn.execute('UPDATE bidder_logins SET enabled=0,salt=NULL,hash=NULL,version=? WHERE workspace_id=?',(secrets.token_hex(16),wid))
            # A removed admin must not linger as a Team Channel member or manager
            # under their tombstoned username.
            conn.execute("UPDATE team_memberships SET status=CASE status WHEN 'invited' THEN 'cancelled' ELSE 'removed' END,removed_at=? WHERE user_id=? AND status IN('active','invited')",(time.time(),user_id))
            self.audit(conn,actor['user_id'],'remove-admin',f"{user_id}:{username}:{wid}")
            return wid

    def change_password(self,token,password,*,expected_workspace=None):
        self.validate_password(password)
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            if identity['is_owner']:self.legacy_auth.change_password('admin',password)
            record=_record(password)
            conn.execute('UPDATE users SET salt=?,hash=?,version=?,must_change=0 WHERE id=?',(record['salt'],record['hash'],record['version'],identity['user_id']))
            conn.execute('DELETE FROM sessions WHERE user_id=?',(identity['user_id'],))
            self.audit(conn,identity['user_id'],'change-password',identity['user_id'])
            user=conn.execute('SELECT * FROM users WHERE id=?',(identity['user_id'],)).fetchone()
            return self._session(conn,user,identity['workspace_id'])

    def switch(self,token,wid,*,expected_workspace=None):
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,owner=True,workspace=expected_workspace)
            workspace=conn.execute('SELECT * FROM workspaces WHERE id=? AND enabled=1',(wid,)).fetchone()
            if not workspace:raise ValueError('Workspace is disabled or unavailable.')
            user=conn.execute('SELECT * FROM users WHERE id=?',(identity['user_id'],)).fetchone()
            self.audit(conn,user['id'],'switch-workspace',wid)
            conn.execute('DELETE FROM sessions WHERE token_hash=?',(hashlib.sha256(token.encode()).hexdigest(),))
            return self._session(conn,user,wid)

    # ---------------------------------------------------------------- team channel
    # Three tiers, enforced here rather than trusted from the client: the
    # workspace owner (every team); a team's manager (their own team, plus the
    # right to invite/remove/transfer within it); a team member (read-only
    # access to their own team's aggregate view, and the right to leave it).
    #
    # The owner's authority tier is unconditional: _team_role always reports
    # 'owner' for every team, regardless of whether the owner also holds an
    # actual team_memberships row there. That row is a separate, optional
    # thing — the owner opting in to being a *tracked teammate* of some team,
    # so that team's manager sees the owner's own application/interview
    # activity the same as anyone else's. It goes through the same invite and
    # acceptance flow as any admin (see eligible_teammates, invite_members,
    # set_manager) and is surfaced to clients only via the team's member list
    # (team_detail/list_teams' `members`), never via `my_role`.

    def _team_role(self,conn,team_id,user_id):
        user=conn.execute('SELECT owner FROM users WHERE id=?',(user_id,)).fetchone()
        if user and user['owner']:return 'owner'
        row=conn.execute("SELECT role FROM team_memberships WHERE team_id=? AND user_id=? AND status='active'",(team_id,user_id)).fetchone()
        return row['role'] if row else None

    def _team_or_404(self,conn,team_id):
        team=conn.execute('SELECT * FROM teams WHERE id=?',(team_id,)).fetchone()
        if not team:raise ValueError('Team not found.')
        return team

    def _active_elsewhere(self,conn,user_id,*,exclude_team=None):
        """True if user_id already has a membership (active or invited) in a team
        other than exclude_team: a teammate belongs to at most one team at a time."""
        row=conn.execute("SELECT 1 FROM team_memberships WHERE user_id=? AND status IN('active','invited') AND team_id IS NOT ?",(user_id,exclude_team)).fetchone()
        return bool(row)

    def _member_rows(self,conn,team_id):
        return [dict(r) for r in conn.execute(
            "SELECT m.*,u.username,u.enabled AS user_enabled,u.owner AS user_owner FROM team_memberships m JOIN users u ON u.id=m.user_id "
            "WHERE m.team_id=? AND m.status IN('active','invited') ORDER BY m.role='manager' DESC,u.username",(team_id,))]

    def _team_avatar_revision(self,conn,team_id):
        row=conn.execute('SELECT revision FROM team_avatars WHERE team_id=?',(team_id,)).fetchone()
        return row['revision'] if row else None

    def eligible_teammates(self,token,*,expected_workspace=None):
        """Enabled admins with no current team membership anywhere — the pool a
        team can be built or grown from. Includes the owner: the owner already
        has unconditional oversight of every team (see _team_role), but can also
        opt in to being a tracked teammate — their own application/interview
        activity visible to a team's manager — the same as any other admin. Any
        admin may list this pool (a team manager needs it to invite); only the
        owner or a team's own manager can actually send an invitation."""
        with self.connect() as conn:
            self.require_session(conn,token,workspace=expected_workspace)
            return [dict(r) for r in conn.execute(
                "SELECT u.id,u.username,u.owner,w.name AS workspace_name FROM users u JOIN workspaces w ON w.id=u.workspace_id "
                "WHERE u.removed_at IS NULL AND u.enabled=1 AND NOT EXISTS("
                "SELECT 1 FROM team_memberships m WHERE m.user_id=u.id AND m.status IN('active','invited')) ORDER BY u.username")]

    def create_team(self,token,name,manager_user_id,invite_user_ids=None,*,expected_workspace=None):
        if not name.strip() or len(name)>100:raise ValueError('Enter a team name of 1–100 characters.')
        invite_user_ids=[uid for uid in (invite_user_ids or []) if uid!=manager_user_id]
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            actor=self.require_session(conn,token,owner=True,workspace=expected_workspace)['user_id']
            manager=conn.execute('SELECT * FROM users WHERE id=? AND removed_at IS NULL AND enabled=1',(manager_user_id,)).fetchone()
            if not manager:raise ValueError('Choose an existing, enabled admin as manager.')
            if self._active_elsewhere(conn,manager_user_id):raise ValueError('That admin already belongs to another team.')
            tid=secrets.token_hex(12)
            now=time.time()
            conn.execute('INSERT INTO teams(id,name,created_by,created_at) VALUES(?,?,?,?)',(tid,name.strip(),actor,now))
            conn.execute("INSERT INTO team_memberships(team_id,user_id,role,status,invited_by,invited_at,responded_at,active_since) VALUES(?,?,'manager','active',?,?,?,?)",
                         (tid,manager_user_id,actor,now,now,now))
            for uid in invite_user_ids:
                member=conn.execute('SELECT * FROM users WHERE id=? AND removed_at IS NULL AND enabled=1',(uid,)).fetchone()
                if not member or self._active_elsewhere(conn,uid):continue
                conn.execute("INSERT INTO team_memberships(team_id,user_id,role,status,invited_by,invited_at) VALUES(?,?,'member','invited',?,?)",(tid,uid,actor,now))
            self.audit(conn,actor,'create-team',tid)
            return tid

    def list_teams(self,token,*,expected_workspace=None):
        with self.connect() as conn:
            identity=self.require_session(conn,token,workspace=expected_workspace)
            if identity['is_owner']:
                teams=[dict(r) for r in conn.execute('SELECT * FROM teams ORDER BY created_at')]
            else:
                teams=[dict(r) for r in conn.execute(
                    "SELECT t.* FROM teams t JOIN team_memberships m ON m.team_id=t.id WHERE m.user_id=? AND m.status='active' ORDER BY t.created_at",
                    (identity['user_id'],))]
            for team in teams:
                members=self._member_rows(conn,team['id'])
                team['members']=members
                team['manager']=next((m for m in members if m['role']=='manager' and m['status']=='active'),None)
                team['my_role']=self._team_role(conn,team['id'],identity['user_id'])
                team['avatar_revision']=self._team_avatar_revision(conn,team['id'])
            pending=[dict(r) for r in conn.execute(
                "SELECT m.team_id,t.name AS team_name,m.invited_at,"
                "(SELECT u.username FROM team_memberships mm JOIN users u ON u.id=mm.user_id WHERE mm.team_id=t.id AND mm.role='manager' AND mm.status='active') AS manager_name "
                "FROM team_memberships m JOIN teams t ON t.id=m.team_id WHERE m.user_id=? AND m.status='invited' ORDER BY m.invited_at",
                (identity['user_id'],))]
            return {'teams':teams,'pending_invites':pending,'is_owner':identity['is_owner']}

    def team_detail(self,token,team_id,*,expected_workspace=None):
        with self.connect() as conn:
            identity=self.require_session(conn,token,workspace=expected_workspace)
            team=dict(self._team_or_404(conn,team_id))
            role=self._team_role(conn,team_id,identity['user_id'])
            if not role:raise PermissionError('You do not have access to this team.')
            team['members']=self._member_rows(conn,team_id)
            team['my_role']=role
            team['avatar_revision']=self._team_avatar_revision(conn,team_id)
            return team

    def invite_members(self,token,team_id,user_ids,*,expected_workspace=None):
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            self._team_or_404(conn,team_id)
            if self._team_role(conn,team_id,identity['user_id']) not in('owner','manager'):raise PermissionError('Only the team manager or the owner can invite.')
            now=time.time()
            invited=[]
            for uid in user_ids:
                member=conn.execute('SELECT * FROM users WHERE id=? AND removed_at IS NULL AND enabled=1',(uid,)).fetchone()
                if not member:continue
                existing=conn.execute('SELECT * FROM team_memberships WHERE team_id=? AND user_id=?',(team_id,uid)).fetchone()
                if existing and existing['status'] in('active','invited'):continue
                if self._active_elsewhere(conn,uid,exclude_team=team_id):continue
                if existing:
                    conn.execute("UPDATE team_memberships SET role='member',status='invited',invited_by=?,invited_at=?,responded_at=NULL,active_since=NULL,removed_at=NULL WHERE id=?",(identity['user_id'],now,existing['id']))
                else:
                    conn.execute("INSERT INTO team_memberships(team_id,user_id,role,status,invited_by,invited_at) VALUES(?,?,'member','invited',?,?)",(team_id,uid,identity['user_id'],now))
                invited.append(uid)
            self.audit(conn,identity['user_id'],'invite-team-member',f'{team_id}:{invited}')
            return invited

    def respond_to_invite(self,token,team_id,accept,*,expected_workspace=None):
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            row=conn.execute("SELECT * FROM team_memberships WHERE team_id=? AND user_id=? AND status='invited'",(team_id,identity['user_id'])).fetchone()
            if not row:raise ValueError('That invitation is no longer available.')
            now=time.time()
            if accept:
                if self._active_elsewhere(conn,identity['user_id'],exclude_team=team_id):raise ValueError('You already belong to another team.')
                conn.execute("UPDATE team_memberships SET status='active',responded_at=?,active_since=? WHERE id=?",(now,now,row['id']))
                if row['role']=='manager':
                    # An owner-initiated manager reassignment (set_manager) leaves the outgoing
                    # manager active as a member until the incoming one actually accepts, rather
                    # than assuming their consent the moment the owner sends the invite.
                    conn.execute("UPDATE team_memberships SET role='member' WHERE team_id=? AND role='manager' AND status='active' AND id!=?",(team_id,row['id']))
            else:
                conn.execute("UPDATE team_memberships SET status='declined',responded_at=? WHERE id=?",(now,row['id']))
            self.audit(conn,identity['user_id'],'accept-team-invite' if accept else 'decline-team-invite',team_id)
            return accept

    def cancel_invite(self,token,team_id,user_id,*,expected_workspace=None):
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            if self._team_role(conn,team_id,identity['user_id']) not in('owner','manager'):raise PermissionError('Only the team manager or the owner can manage invitations.')
            row=conn.execute("SELECT * FROM team_memberships WHERE team_id=? AND user_id=? AND status='invited'",(team_id,user_id)).fetchone()
            if not row:raise ValueError('That invitation is no longer pending.')
            conn.execute("UPDATE team_memberships SET status='cancelled',responded_at=? WHERE id=?",(time.time(),row['id']))
            self.audit(conn,identity['user_id'],'cancel-team-invite',f'{team_id}:{user_id}')

    def remove_member(self,token,team_id,user_id,*,expected_workspace=None):
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            if self._team_role(conn,team_id,identity['user_id']) not in('owner','manager'):raise PermissionError('Only the team manager or the owner can remove a member.')
            row=conn.execute("SELECT * FROM team_memberships WHERE team_id=? AND user_id=? AND status='active'",(team_id,user_id)).fetchone()
            if not row:raise ValueError('That admin is not an active member of this team.')
            if row['role']=='manager':raise ValueError('Reassign the manager before removing them.')
            conn.execute("UPDATE team_memberships SET status='removed',removed_at=? WHERE id=?",(time.time(),row['id']))
            self.audit(conn,identity['user_id'],'remove-team-member',f'{team_id}:{user_id}')

    def leave_team(self,token,team_id,*,expected_workspace=None):
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            row=conn.execute("SELECT * FROM team_memberships WHERE team_id=? AND user_id=? AND status='active'",(team_id,identity['user_id'])).fetchone()
            if not row:raise ValueError('You are not an active member of this team.')
            if row['role']=='manager':raise ValueError('Transfer the manager role to someone else before leaving.')
            conn.execute("UPDATE team_memberships SET status='removed',removed_at=? WHERE id=?",(time.time(),row['id']))
            self.audit(conn,identity['user_id'],'leave-team',team_id)

    def set_manager(self,token,team_id,new_manager_user_id,*,expected_workspace=None):
        """Owner-only reassignment to any eligible admin, or a manager handing
        the role to an existing active member of their own team (self-transfer)."""
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            role=self._team_role(conn,team_id,identity['user_id'])
            if role not in('owner','manager'):raise PermissionError('Only the team manager or the owner can change the manager.')
            current=conn.execute("SELECT * FROM team_memberships WHERE team_id=? AND role='manager' AND status='active'",(team_id,)).fetchone()
            if current and current['user_id']==new_manager_user_id:return  # already the manager
            now=time.time()
            if role=='manager':
                target=conn.execute("SELECT * FROM team_memberships WHERE team_id=? AND user_id=? AND role='member' AND status='active'",(team_id,new_manager_user_id)).fetchone()
                if not target:raise ValueError('Choose an existing, active member of this team to hand the role to.')
                conn.execute("UPDATE team_memberships SET role='manager' WHERE id=?",(target['id'],))
                if current:conn.execute("UPDATE team_memberships SET role='member' WHERE id=?",(current['id'],))
            else:
                member=conn.execute('SELECT * FROM users WHERE id=? AND removed_at IS NULL AND enabled=1',(new_manager_user_id,)).fetchone()
                if not member:raise ValueError('Choose an existing, enabled admin.')
                existing=conn.execute('SELECT * FROM team_memberships WHERE team_id=? AND user_id=?',(team_id,new_manager_user_id)).fetchone()
                if existing and existing['status']=='active':
                    # Already a consenting member of this team: promoting them to manager
                    # needs no further acceptance, so the hand-off happens immediately.
                    conn.execute("UPDATE team_memberships SET role='manager' WHERE id=?",(existing['id'],))
                    if current:conn.execute("UPDATE team_memberships SET role='member' WHERE id=?",(current['id'],))
                elif existing and existing['status']=='invited':
                    conn.execute("UPDATE team_memberships SET role='manager' WHERE id=?",(existing['id'],))
                elif self._active_elsewhere(conn,new_manager_user_id,exclude_team=team_id):
                    raise ValueError('That admin already belongs to another team.')
                elif existing:
                    # Not currently a member here (declined/removed/cancelled before): becoming
                    # manager is a new responsibility, so this is an invitation, not an
                    # assumption of consent — respond_to_invite demotes the outgoing manager
                    # only once this one actually accepts.
                    conn.execute("UPDATE team_memberships SET role='manager',status='invited',invited_by=?,invited_at=?,responded_at=NULL,active_since=NULL,removed_at=NULL WHERE id=?",(identity['user_id'],now,existing['id']))
                else:
                    conn.execute("INSERT INTO team_memberships(team_id,user_id,role,status,invited_by,invited_at) VALUES(?,?,'manager','invited',?,?)",(team_id,new_manager_user_id,identity['user_id'],now))
            self.audit(conn,identity['user_id'],'change-team-manager',f'{team_id}:{new_manager_user_id}')

    def set_team_avatar(self,token,team_id,pixels,*,expected_workspace=None):
        """Replace or remove a team's photo — the team's manager, or the owner,
        the same tier that can already invite, remove or hand off the manager
        role. pixels is the same base64 fixed-size-RGB encoding personal avatar
        uploads use (see avatars.encode_avatar); None removes the photo."""
        from .avatars import encode_avatar
        with self._lock,self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            identity=self.require_session(conn,token,workspace=expected_workspace)
            self._team_or_404(conn,team_id)
            if self._team_role(conn,team_id,identity['user_id']) not in('owner','manager'):
                raise PermissionError('Only the team manager or the owner can change the team photo.')
            if pixels is None:
                conn.execute('DELETE FROM team_avatars WHERE team_id=?',(team_id,))
                revision=None
            else:
                png=encode_avatar(pixels)
                revision=hashlib.sha256(png).hexdigest()[:24]
                conn.execute("INSERT INTO team_avatars(team_id,revision,png) VALUES(?,?,?) "
                             "ON CONFLICT(team_id) DO UPDATE SET revision=excluded.revision,png=excluded.png",(team_id,revision,png))
            self.audit(conn,identity['user_id'],'set-team-avatar',team_id)
            return revision

    def team_avatar_png(self,token,team_id,*,expected_workspace=None):
        """The team's photo bytes, for anyone with access to the team (same
        boundary as team_detail); None if no photo has been set."""
        with self.connect() as conn:
            identity=self.require_session(conn,token,workspace=expected_workspace)
            self._team_or_404(conn,team_id)
            if not self._team_role(conn,team_id,identity['user_id']):
                raise PermissionError('You do not have access to this team.')
            row=conn.execute('SELECT png FROM team_avatars WHERE team_id=?',(team_id,)).fetchone()
            return row['png'] if row else None
