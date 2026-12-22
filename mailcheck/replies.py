"""Explicit Outlook and SMTP replies with a durable, account-scoped delivery ledger."""
from __future__ import annotations
import base64
import json
import smtplib
from datetime import datetime, timezone
from urllib.parse import quote
from uuid import UUID
import httpx
from pydantic import BaseModel, Field, field_validator, model_validator
from typing import Literal
from . import config, db, outgoing, reply_attachments
from .outlook_auth import acquire_token, OutlookAuthError

SEND_SCOPES = ['Mail.Read','Mail.Send']
# A reply with files is built as a draft, which Microsoft only lets apps with write access create.
DRAFT_SCOPES = ['Mail.Read','Mail.ReadWrite','Mail.Send']
UPLOAD_CHUNK = 320 * 1024 * 12
INLINE_ATTACHMENT_LIMIT = 3_000_000
GRAPH = 'https://graph.microsoft.com/v1.0'
SCHEMA = """
CREATE TABLE IF NOT EXISTS mail_replies (
 operation TEXT PRIMARY KEY,message_pk INTEGER NOT NULL,account_id INTEGER NOT NULL,
 original_message_id TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,mode TEXT NOT NULL,mark_done INTEGER NOT NULL,
 status TEXT NOT NULL,created_at TEXT NOT NULL,sent_at TEXT,
 recipients TEXT NOT NULL DEFAULT '{}',error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_mail_replies_message ON mail_replies(message_pk,created_at);
"""

class ReplyBody(BaseModel):
    operation: UUID
    body: str = Field(default='',max_length=30000)
    mode: Literal['reply','reply_all'] = 'reply'
    mark_done: bool = False
    expected_message_id: str | None = Field(default=None,max_length=4000)
    expected_account_label: str | None = Field(default=None,max_length=253)
    attachments: list[str] = Field(default_factory=list,max_length=reply_attachments.MAX_FILES)

    @field_validator('attachments')
    @classmethod
    def valid_attachments(cls,value):
        if not all(reply_attachments.is_id(item) for item in value) or len(set(value))!=len(value):
            raise ValueError('An attached file is invalid. Remove it and attach it again.')
        return value

    @model_validator(mode='after')
    def not_empty(self):
        # Like Outlook, a message may be only its files.
        if not self.body.strip() and not self.attachments: raise ValueError('Write a reply before sending.')
        return self

class ReplyError(Exception):
    def __init__(self,message,status=400):
        super().__init__(message)
        self.status=status

def client_id():
    return config.load().outlook.client_id

def graph_client(token):
    return httpx.Client(timeout=45,headers={'Authorization':f'Bearer {token}','Accept':'application/json'})

def account_message(conn,pk):
    row=conn.execute('''SELECT m.*,a.label AS account_label,a.email AS account_email,
        a.provider,a.enabled,a.imap_host,a.imap_port,a.use_ssl FROM messages m JOIN accounts a ON a.id=m.account_id WHERE m.id=?''',(pk,)).fetchone()
    if not row: raise ReplyError('No such message.',404)
    if row['provider'] not in ('outlook','imap'): raise ReplyError('This account does not support replies.')
    if not row['enabled']: raise ReplyError('Enable this account before sending replies.')
    if row['provider']=='outlook' and not client_id(): raise ReplyError('Configure Microsoft sign-in before sending replies.')
    return dict(row)

def token_for(row,scopes=None):
    try: return acquire_token(row['account_label'],client_id(),scopes=scopes or SEND_SCOPES)
    except OutlookAuthError as exc:
        raise ReplyError('Reconnect this Outlook account to grant '+('Mail.ReadWrite permission to send replies with attachments.' if scopes else 'Mail.Send permission for replies.'),409) from exc

def metadata(client,row):
    fields='id,internetMessageId,subject,from,replyTo,toRecipients,ccRecipients'
    try:
        response=client.get(f"{GRAPH}/me/messages/{quote(row['uid'] or '',safe='')}",params={'$select':fields}) if row['uid'] else None
        if response is None or response.status_code==404:
            original=row['message_id'].replace("'","''")
            response=client.get(f'{GRAPH}/me/messages',params={'$filter':f"internetMessageId eq '{original}'",'$select':fields,'$top':2})
            check_response(response)
            payload=response.json()
            if not isinstance(payload,dict) or not isinstance(payload.get('value'),list):
                raise ValueError('Invalid message listing')
            matches=payload['value']
            if len(matches)!=1: raise ReplyError('The original message could not be found in this mailbox. Refresh mail and try again.',404)
            item=matches[0]
        else:
            check_response(response)
            item=response.json()
        if not isinstance(item,dict):
            raise ValueError('Invalid message metadata')
    except (httpx.TransportError,ValueError) as exc:
        raise ReplyError('Could not load the original message from Microsoft. Your reply has not been sent.',502) from exc
    if not isinstance(item.get('id'),str) or not item['id'].strip():
        raise ReplyError('Microsoft returned no valid message identifier.',502)
    if not row['message_id'].startswith('<graph-') and item.get('internetMessageId')!=row['message_id']:
        raise ReplyError('The stored message no longer matches the mailbox message. Refresh mail before replying.',409)
    return item

def check_response(response):
    if response.status_code in (401,403): raise ReplyError('Reconnect this Outlook account to grant permission for replies.',409)
    if response.status_code>=400: raise ReplyError(f'Microsoft rejected the request (HTTP {response.status_code}). No reply was sent.',502)

def addresses(values):
    if values is None:return []
    if not isinstance(values,list):
        raise ReplyError('The original message has invalid recipient metadata. No reply was sent.',502)
    result=[]
    for item in values:
        if not isinstance(item,dict):
            raise ReplyError('The original message has invalid recipient metadata. No reply was sent.',502)
        email=item.get('emailAddress')
        if email is None:continue
        if not isinstance(email,dict):
            raise ReplyError('The original message has invalid recipient metadata. No reply was sent.',502)
        address=email.get('address')
        if address is None or address=='':continue
        if not isinstance(address,str) or '\r' in address or '\n' in address:
            raise ReplyError('The original message has invalid recipient metadata. No reply was sent.',502)
        result.append(address)
    return list(dict.fromkeys(result))

def envelope(row,item,mode):
    to=addresses(item.get('replyTo')) or addresses([item.get('from') or {}])
    cc=[]
    if mode=='reply_all':
        to+=addresses(item.get('toRecipients'))
        cc=addresses(item.get('ccRecipients'))
    own=row['account_email'].casefold()
    to=list({a.casefold():a for a in to if a.casefold()!=own}.values())
    cc=list({a.casefold():a for a in cc if a.casefold()!=own and a.casefold() not in {b.casefold() for b in to}}.values())
    subject=item.get('subject') or '(no subject)'
    if not isinstance(subject,str):
        raise ReplyError('The original message has invalid subject metadata. No reply was sent.',502)
    return {'from':row['account_email'],'to':to,'cc':cc,'subject':subject if subject.lower().startswith('re:') else 'Re: '+subject}

def context(conn,pk,mode='reply'):
    row=account_message(conn,pk)
    if row['provider']=='imap':
        if not outgoing.settings(conn,row['account_id']):raise ReplyError('Configure outgoing mail for this account before replying.',409)
        try:item=outgoing.metadata(row)
        except outgoing.OutgoingError as exc:raise ReplyError(str(exc),409) from exc
    else:
        with graph_client(token_for(row)) as client:item=metadata(client,row)
    return envelope(row,item,mode)

def history(conn,pk):
    return [dict(r) for r in conn.execute("""SELECT r.operation,r.body,r.mode,r.status,r.created_at,r.sent_at,r.recipients,r.error FROM mail_replies r JOIN messages m ON m.id=r.message_pk AND m.account_id=r.account_id AND m.message_id=r.original_message_id WHERE m.id=? ORDER BY r.created_at""",(pk,))]

def recipients_with_files(recipients,files):
    return {**recipients,'attachments':[{'name':f['name'],'size':f['size']} for f in files]} if files else recipients

def delete_draft(client,draft):
    try: client.delete(f"{GRAPH}/me/messages/{quote(draft,safe='')}")
    except httpx.HTTPError: pass

def build_draft(client,item,body,files):
    """Create the reply draft and attach every file; nothing is sent here."""
    action='createReplyAll' if body.mode=='reply_all' else 'createReply'
    created=client.post(f"{GRAPH}/me/messages/{quote(item['id'],safe='')}/{action}",json={'message':{'body':{'contentType':'Text','content':body.body}}})
    if created.status_code!=201:
        check_response(created)
        raise ReplyError(f'Microsoft could not prepare the reply (HTTP {created.status_code}). No reply was sent.',502)
    try:
        draft=created.json()['id']
        if not isinstance(draft,str) or not draft: raise ValueError('No draft id')
    except (ValueError,KeyError,TypeError) as exc:
        raise ReplyError('Microsoft returned no valid draft. No reply was sent.',502) from exc
    try:
        for meta in files: attach_file(client,draft,meta)
    except BaseException:
        delete_draft(client,draft)
        raise
    return draft

def attach_file(client,draft,meta):
    data=reply_attachments.read(meta)
    base=f"{GRAPH}/me/messages/{quote(draft,safe='')}/attachments"
    name=meta['name']
    if len(data)<=INLINE_ATTACHMENT_LIMIT:
        response=client.post(base,json={'@odata.type':'#microsoft.graph.fileAttachment','name':name,'contentType':meta['content_type'],
            'contentBytes':base64.b64encode(data).decode('ascii')})
        if response.status_code!=201:
            check_response(response)
            raise ReplyError(f'Microsoft did not accept "{name}" (HTTP {response.status_code}). No reply was sent.',502)
        return
    session=client.post(base+'/createUploadSession',json={'AttachmentItem':{'attachmentType':'file','name':name,'size':len(data),'contentType':meta['content_type']}})
    if session.status_code!=200:
        check_response(session)
        raise ReplyError(f'Microsoft did not accept "{name}" (HTTP {session.status_code}). No reply was sent.',502)
    try: upload_url=session.json()['uploadUrl']
    except (ValueError,KeyError,TypeError) as exc: raise ReplyError('Microsoft returned no upload address. No reply was sent.',502) from exc
    if not isinstance(upload_url,str) or not upload_url.startswith('https://'):
        raise ReplyError('Microsoft returned an invalid upload address. No reply was sent.',502)
    for start in range(0,len(data),UPLOAD_CHUNK):
        chunk=data[start:start+UPLOAD_CHUNK]
        # The upload address is pre-authorized; the Graph token must not be sent to it.
        response=httpx.put(upload_url,content=chunk,timeout=120,headers={'Content-Length':str(len(chunk)),'Content-Range':f'bytes {start}-{start+len(chunk)-1}/{len(data)}'})
        if response.status_code not in (200,201,202):
            raise ReplyError(f'Microsoft did not accept "{name}" (HTTP {response.status_code}). No reply was sent.',502)

def send(pk,body):
    operation=str(body.operation)
    with db.session() as conn:
        conn.execute('BEGIN IMMEDIATE')
        previous=conn.execute('SELECT * FROM mail_replies WHERE operation=?',(operation,)).fetchone()
        if previous:
            if ((previous['message_pk'],previous['body'],previous['mode'],bool(previous['mark_done']))!=(pk,body.body,body.mode,body.mark_done)
                    or body.expected_message_id is not None and body.expected_message_id!=previous['original_message_id']):
                raise ReplyError('This send request has already been used for another reply.',409)
            # A saved receipt remains authoritative after retention removes or
            # reuses the original local message number. Replaying it never
            # resolves a replacement message or makes another provider call.
            if previous['status']=='sent': return {'ok':True,'sent_at':previous['sent_at'],'done':bool(previous['mark_done']) and not bool(previous['error']),'warning':previous['error']}
            if previous['status'] in ('preparing','sending','unknown'):
                raise ReplyError('Delivery is not confirmed. Do not resend this reply until its delivery is verified; The mail server may have accepted it.',409)
        row=account_message(conn,pk)
        if ((body.expected_message_id is not None and body.expected_message_id!=row['message_id'])
                or (body.expected_account_label is not None and body.expected_account_label!=row['account_label'])):
            raise ReplyError('This message changed while the reply was open. Refresh the message before sending.',409)
        if previous:
            if (previous['account_id'],previous['original_message_id'])!=(row['account_id'],row['message_id']):
                raise ReplyError('This send request has already been used for another reply.',409)
            if set(body.attachments)!=reply_attachments.bound_to(operation,pk,row['account_id']):
                raise ReplyError('This send request has already been used for another reply.',409)
        def send_not_started(other):
            found=conn.execute('SELECT status FROM mail_replies WHERE operation=?',(other,)).fetchone()
            return found is None or found['status']=='failed'
        try: files=reply_attachments.claim(body.attachments,operation,pk,row['account_id'],send_not_started)
        except reply_attachments.AttachmentError as exc: raise ReplyError(str(exc),exc.status) from exc
        if previous:
            conn.execute("UPDATE mail_replies SET status='preparing',error='' WHERE operation=?",(operation,))
        else:
            conn.execute("INSERT INTO mail_replies(operation,message_pk,account_id,original_message_id,body,mode,mark_done,status,created_at) VALUES(?,?,?,?,?,?,?,'preparing',?)",
                (operation,pk,row['account_id'],row['message_id'],body.body,body.mode,int(body.mark_done),datetime.now(timezone.utc).isoformat()))
    attempted=False
    try:
        warning=''
        if row['provider']=='imap':
            with db.session() as conn: smtp_settings=outgoing.settings(conn,row['account_id'])
            if not smtp_settings:raise ReplyError('Configure outgoing mail for this account before replying.',409)
            item=outgoing.metadata(row)
            recipients=envelope(row,item,body.mode)
            if not recipients['to']:raise ReplyError('No reply recipient was found for this message.')
            mail=outgoing.message(row,item,recipients,body.body,operation,[(f['name'],f['content_type'],reply_attachments.read(f)) for f in files])
            smtp=outgoing.open_smtp(row['account_label'],smtp_settings)
            try:
                with db.session() as conn:conn.execute("UPDATE mail_replies SET status='sending',recipients=? WHERE operation=?",(json.dumps(recipients_with_files(recipients,files)),operation))
                attempted=True
                try:
                    refused=smtp.send_message(mail,from_addr=row['account_email'],to_addrs=recipients['to']+recipients['cc'])
                except (smtplib.SMTPRecipientsRefused,smtplib.SMTPDataError) as exc:
                    attempted=False
                    raise ReplyError('The outgoing server rejected this reply. Check the recipients and try again.',502) from exc
                if refused:warning='The server accepted the reply, but some recipients were rejected: '+', '.join(refused)
            finally:
                # Closing a connection must not turn an accepted send into a retry.
                try:smtp.close()
                except (OSError,smtplib.SMTPException):pass
        else:
            with graph_client(token_for(row,DRAFT_SCOPES if files else None)) as client:
                item=metadata(client,row)
                recipients=envelope(row,item,body.mode)
                if not recipients['to']: raise ReplyError('No reply recipient was found for this message.')
                # Files need a draft to hang on; it is built before anything is sent,
                # so a failure up to here is a clean, retryable failure.
                draft=build_draft(client,item,body,files) if files else None
                with db.session() as conn:
                    conn.execute("UPDATE mail_replies SET status='sending',recipients=? WHERE operation=?",(json.dumps(recipients_with_files(recipients,files)),operation))
                attempted=True
                # Never retry a send: a timed-out POST can still have been accepted.
                if draft:
                    response=client.post(f"{GRAPH}/me/messages/{quote(draft,safe='')}/send")
                else:
                    action='replyAll' if body.mode=='reply_all' else 'reply'
                    response=client.post(f"{GRAPH}/me/messages/{quote(item['id'],safe='')}/{action}",json={'message':{'body':{'contentType':'Text','content':body.body}}})
                if response.status_code!=202:
                    if response.status_code>=500: raise httpx.ReadError('Microsoft did not confirm acceptance.')
                    attempted=False
                    check_response(response)
                    raise ReplyError(f'Microsoft did not accept the reply (HTTP {response.status_code}).',502)
        sent_at=datetime.now(timezone.utc).isoformat()
        reply_attachments.release(f['id'] for f in files)
        with db.session() as conn:
            # Collection can prune and reuse a message number while the
            # provider request is in flight. Lock the identity check and Done
            # update together so only the message that was replied to changes.
            conn.execute('BEGIN IMMEDIATE')
            if body.mark_done and not warning:
                original=conn.execute('SELECT 1 FROM messages WHERE id=? AND account_id=? AND message_id=?',
                    (pk,row['account_id'],row['message_id'])).fetchone()
                if not original:
                    warning='The reply was sent, but the original message is no longer stored. It could not be marked Done.'
            conn.execute("UPDATE mail_replies SET status='sent',sent_at=?,error=? WHERE operation=?",(sent_at,warning,operation))
            if body.mark_done and not warning: db.set_handled(conn,pk,True)
        return {'ok':True,'sent_at':sent_at,'done':body.mark_done and not warning,'warning':warning}
    except (ReplyError,reply_attachments.AttachmentError,httpx.TransportError,outgoing.OutgoingError,smtplib.SMTPException,OSError) as exc:
        error=('Delivery is not confirmed. The mail server may have accepted your reply. Do not resend until delivery is verified.' if attempted else str(exc))
        with db.session() as conn:
            conn.execute('UPDATE mail_replies SET status=?,error=? WHERE operation=?',('unknown' if attempted else 'failed',error,operation))
        raise ReplyError(error,409 if attempted else getattr(exc,'status',502)) from exc
