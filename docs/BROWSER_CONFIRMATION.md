# Browser application confirmation

OfferPath's Chrome side panel shows the bidder's assigned Sourcing To do rows. Opening a job there uses the same opened marker as OfferPath Sourcing. The panel header shows the installed extension version. Its logo, colors and light or dark mode follow the signed-in OfferPath tab while it is connected. The toolbar uses the OfferPath logo.

## Screenshot review availability

The To do list and screenshot submission follow current bidder assignments. Bidders can submit screenshots for manually worked HTTPS jobs in their own Sourcing sheets, including complex links Auto-Bid added before its link intake was removed. Managed one-page queue jobs use the queue’s existing completion workflow. The `OFFERPATH_BROWSER_CONFIRMATION_PILOT` setting controls optional email matching and pilot reporting.

Images live in the private workspace database, expire from the review interface after 30 days and are purged from live storage during later uploads. Database archives can keep their own copies.

## Install and connect

1. In OfferPath, open **Sourcing** and choose **Chrome extension**. Extract the ZIP, open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select the extracted folder containing `manifest.json`. Use Chrome 116 or later.
2. Open the extension and save the approved OfferPath HTTPS address. Sign in as a bidder and click the OfferPath toolbar icon on **Sourcing** to connect that tab. Keep the tab open while applying.
3. In the side panel, select a candidate under **To do** and click the job row. The side panel highlights it as **Current application** and OfferPath marks that same row opened. **Capture screenshot** and **Send screenshot** stay at the top of the panel. Capture the page you want the admin to see. If Chrome asks for tab permission, click the OfferPath toolbar icon on that tab. Review the preview for private information, then select **Send screenshot**. Use **Back to To do** to pick the next job.

Open another job from **To do** whenever you need to switch. Selecting an already open job focuses its existing tab. You can also switch directly between browser tabs. The panel follows the active tab and keeps its screenshot preview separate from other jobs in the current browser session.

Screenshots from tracked HTTPS application steps, including account creation and sign-in, can be sent for admin review on supported jobs. A tab switch during capture cancels that capture. An obvious posting change or unsupported handoff ends the job association. Open the job from **To do** to capture a screenshot for that row.

A job stays linked to its tab through redirects, back and forward, error pages, tab swaps and pages that open the application in a new tab. Only opening a different job posting ends the link, and it recovers when the tab returns to the job or the bidder chooses **Use this tab for this job**. A page reached by an unusual route (for example a typed address on another site) is followed and marked for a check. **Navigation diagnostics** in the panel lists the last page changes (origin and path only) with the decision made; copy it when a tab loses its job.

The side panel shows the country OfferPath detects for this connection and whether it detects a VPN. A confirmed location outside the United States pauses **To do** and prevents new job launches. It resumes automatically after a location recheck. **Check again** checks immediately after switching networks.

The OfferPath frontend production build bundles the matching extension ZIP. The download is available to signed-in admins and bidders on Sourcing.

## Review in Sourcing

**Review screenshots** in the Job sourcing top bar opens one queue of every waiting screenshot, across all bidders and accounts, oldest first. Pick a bidder to narrow it. **Approve** (A) becomes available once the picture has loaded; **Reject** (R), next (J), previous (K) and zoom (Z) also have keys. The same queue is available in OfferPath Mini. You can also review inside one account's sheet, below.

## When a resume or personal info changes

A bidder assigned to the account is alerted on any page, and hears or sees a desktop alert if they turned those on. The account's job list is replaced by one step: download the new resume, read the highlighted changes, confirm. Until then the server refuses to open that account's jobs, from the page or the extension. Bidders already assigned when this was installed start from the version that was current; a newly assigned bidder confirms once before starting. **Accounts → Profile & resume** shows who has confirmed.

## Review in one sheet

A submitted screenshot highlights its original row and leaves **Check** unchecked. In Job sourcing, select the candidate account and choose **Screenshots to review**. Select the row’s **Check** checkbox to approve the evidence and complete the job in one step. You can also open **View screenshot** and select **Approve screenshot** for the same result. OfferPath removes the completed job from the side-panel queue. For insufficient evidence, use **Reject screenshot** in the preview.

If the platform completes a job before the bidder sends a screenshot, the extension shows the completed status. If a screenshot was already pending, open it and choose **Approve screenshot** or **Reject screenshot** to resolve the evidence from the completed row.

The Sourcing editor reports pilot totals for exact email matches and screenshot-only confirmations. The manual Apply check participates in ordinary checked-work rules. Live paid confirmation totals continue to use the existing email reporting during the pilot.
