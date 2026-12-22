# Using Money Locations

## First import

1. Install the add-on, start it and open **Open web UI**. Home Assistant ingress uses your Home Assistant login without an extra password. For a standalone website, configure the Google Cloudflare Access sign-in described in README.md, or set the legacy `web_password` option.
2. In **Backups & settings**, select the separately supplied history JSON and choose **Import history**.
3. Check the latest financial position, account classifications and active account list.

The initial import includes account classifications, historical balances, aggregate contribution records and original displayed Summary values for audit. It preserves blanks and flags incomplete history as provisional. The app calculates future periods locally. It does not maintain a second editable Google Sheet.

## Sign-in and security

The direct standalone interface uses the same existing Cloudflare Access Google identity provider as Listening and AudioShelf. Configure `cloudflare_team_domain`, a **unique Money Locations** `cloudflare_audience`, and `cloudflare_owner_email` together. The Cloudflare application must allow only your Google identity. The backend enforces the same email restriction, verifies JWT signatures and audience for every request, and does not let an old password cookie bypass it. Sign out via Cloudflare; this also affects other Cloudflare Access sessions. Home Assistant ingress remains protected by Home Assistant instead. Keep the direct port behind an HTTPS Cloudflare Tunnel and Access policy; never expose it unauthenticated.

## Monthly check-in

Choose **Monthly check-in**, set the actual snapshot date and start a check-in. Income and all activity cover the interval from the preceding final snapshot to this date, not an assumed calendar month.

Enter each balance, or choose **Unchanged** to explicitly confirm the previous value. Mortgages and credit-card debts are negative. Drafts save automatically after a short pause; the header shows whether saving succeeded. You may leave a draft incomplete and resume it later. Navigating away saves outstanding draft edits. Final snapshot edits are saved explicitly.

Expand an investment account to enter own-money contributions and withdrawals. For example, moving money from one investment account to another is a withdrawal at the source and a contribution at the destination. Moving cash into an investment requires the contribution on the investment account; cash growth comes from explicitly entered interest rather than cash balance movements.

For cash accounts, enter interest credited. Do not enter the same interest as ordinary income. For investment accounts, reinvested dividends and interest already inside the balance are part of growth, not own-money contributions. A distribution paid out should be entered as a withdrawal from the investment, including when the provider describes it as interest or a dividend.

Enter ordinary net income by source. Additional sources can be added in settings. All blank activity fields are treated as zero only when you confirm the completeness checkbox; until then results are provisional. Blank balances remain missing, not confirmed zeros. Finalising requires all required balances and the activity confirmation.

Use **Review period** to inspect the accounting breakdown, sanity warnings and missing entries. Savings and spending are inferred from the balance movement; the breakdown is therefore not an independent reconciliation check.

You can correct figures on an existing final snapshot without changing its date. If you need to move a final snapshot or insert a new snapshot between existing final periods, reopen the affected later snapshot first. Reopening a final snapshot also reopens every later final snapshot as a draft, preserving their data but requiring those periods to be reviewed and finalised again in chronological order.

## Pension relief and bonuses

- Enter your personal SIPP contribution as an own-money contribution against the SIPP.
- Enter the basic-rate top-up once, when it first enters the balance you are recording. If the provider includes pending relief in the displayed balance, record it then and do not add it again on settlement.
- Enter additional relief received from HMRC as **Additional pension tax benefit received**. This may be a cash refund or an identified pension-related benefit through a tax code. Ordinary net income must exclude that same amount, avoiding double counting.
- An entire tax refund is not necessarily pension relief. Record the identified pension-related amount.
- Expected future relief outside recorded balances is not included in net worth. It can be noted in the period notes. An automatic pending-relief ledger is not part of this version.
- LISA bonuses use the account relief/bonus field and also sit outside ordinary savings and investment growth.

These entries classify increases that are already in recorded balances. They never add money to a balance a second time.

## Mortgage and calculation conventions

This tracker uses the owner's investment-cost convention for mortgage interest:

1. Calculate each investment's gross return as closing balance minus opening balance minus contributions plus withdrawals minus relief/bonuses minus exceptional account capital changes.
2. Allocate mortgage interest in proportion to closing stocks and P2P balances. Cash, crypto and property receive no allocation. Amounts are rounded to pennies with a residual adjustment so costs sum exactly. If there is no eligible balance, show the entire mortgage cost as unallocated investment cost.
3. Net investment return = gross return minus mortgage interest.
4. Inferred savings from ordinary income = change in net financial assets minus net investment return minus tax benefits minus exceptional capital changes.
5. Inferred spending = ordinary income minus inferred savings.
6. Excluded payments reduce both displayed income and displayed spending by the same amount, leaving savings unchanged.

The source spreadsheet's original proportional allocation used closing stocks and P2P balances. Some later stock-profit formulas omitted their share of mortgage interest even though the overall return deducted the entire cost. This app consistently applies the intended allocation so grouped returns agree with the total.

Mortgage principal is calculated from the change in the mortgage balance, adjusted for any exceptional capital change recorded against that account. For straightforward repayments, enter the interest directly or use the helper: total payments minus reduction in debt. Borrowing, fees and capitalised interest need explicit treatment; the helper must not be used blindly for those periods.

Income saved into cash and investments and principal repaid are shown separately. Other savings is the total inferred savings figure less mortgage principal; it can also reflect other debt repayments and receivable changes. Ordinary account transfers are not overall capital changes.

Net financial assets deliberately include the mortgage as a negative balance even when the property value is excluded. This reflects the owner's treatment of the mortgage as financing held alongside the investment portfolio. Mortgage principal repayment therefore increases net financial assets just as adding the same amount to an investment account would.

## Exceptional changes

An account capital adjustment explains a balance movement outside contributions, growth and ordinary income, such as a receivable write-off. Positive adds value, negative removes value. For a new mortgage advance, the debt increase is negative capital on the mortgage, offset by positive capital in the receiving cash account. The pair does not change savings.

The overall capital-change field is for adjustments not already recorded against an account. Do not enter the same adjustment in both places. Historic legacy transfer amounts are preserved as reference data; the app does not assume they are gains, income or capital changes.

## Home value

Add dated valuations of your share of the property in settings. A snapshot uses the latest valuation on or before that date. There is no interpolation and no assumed historic property value. The default headline is **Net financial assets**, which includes the mortgage and excludes property value. Enabling home value shows **Total net worth including home** by adding the latest applicable property valuation. Revaluation is separate from savings. Update a valuation by saving another value on the same date.

## Account management

Inactive accounts remain in history. A previously non-zero account must still be closed with an explicit zero balance before it can disappear from a new check-in. Account names, notes and active status are editable. Type, wrapper and accessibility are locked once used in history, avoiding accidental restatement of past results. New accounts become part of newly created check-ins.

## Backups and recovery

The authoritative database is stored in the app's private `/data/money-locations/money.sqlite`. Home Assistant backups that select the Money Locations app now include its database, revision checkpoints and LifeStage session. You need not include the entire `share` folder just to protect this app.

When upgrading from `/share/money_locations/money.sqlite`, the app uses SQLite's online backup API to copy the database into private storage, incorporates committed WAL data, checks integrity and preserves the old database. The LifeStage session file is moved by a separate safe copy. Neither legacy file is deleted. An existing private database is never overwritten and an invalid legacy database stops migration rather than starting with empty financial data.

Private `/data` persists across normal updates and is protected by add-on backups, but uninstalling an app or changing its slug can remove its private data. Preserve a restorable Home Assistant backup before those operations. The older shared files may be retained as a recovery copy until a new backup has been verified.

In version 0.1.0, ordinary updates and restarts preserved `/data`, but uninstalling removed it. A change of add-on repository/slug also creates a different `/data` directory. If history has already disappeared, check the old installation’s recovery copies or restore its Home Assistant backup and export JSON; otherwise reimport the original history JSON. This release cannot recover a database already deleted without a backup.

Every successful snapshot/account edit retains a copy of the preceding financial state inside the database. Provider syncs update their separate records without making a full duplicate on each pull. Restoring a complete backup also checkpoints the previous provider records. The app retains 40 non-draft checkpoints plus 10 draft checkpoints. These recovery copies protect against editing mistakes, but are on the same device: export a complete JSON backup or take Home Assistant backups for device-loss recovery.

**Complete backup (JSON)** includes all accounts, snapshot balances and activity, notes, source metadata, home valuations, imported LifeStage accounts/transactions and account mappings. Passwords and session cookies are excluded. It restores the whole current dataset. Recovery history itself is retained only in Home Assistant's database backup. **Balance history (CSV)** exports account balances and flows, not the complete dataset; use JSON for restoration.

To restore, download a recovery copy or use an exported JSON file. Select it under **Import or restore** and type `RESTORE` when replacing existing data. The current state is backed up before replacement. Files are validated before an atomic database update. A stale browser revision is rejected instead of overwriting another tab's changes.

## Current scope

GBP and a single household dataset. LifeStage imports are optional. No direct bank connections, Google Drive synchronisation, statement imports, OCR or AI. Pension entitlement outside tracked accounts is not valued. Historical account-level returns cannot be recovered from aggregate category flows. Percentage returns currently use gross inferred return divided by opening balance as a sanity check; they are not Modified Dietz or another money-weighted performance measure. No commercial API credentials are needed. LifeStage uses your existing website login.

## Login and access

Set `web_password` in the add-on Configuration tab and restart. Passwords are verified with a salted PBKDF2 hash in memory; they are never stored in the financial dataset or exports. Sessions expire after 12 hours, and restarting or changing the password logs everybody out. Five failed attempts temporarily block further logins. Password login protects both Ingress and direct access, including exports and recovery copies. Without a password, production shows configuration instructions and provides no financial API access.

Ingress stays on port 8099 and accepts only the Home Assistant ingress proxy. For optional direct LAN access, enable the separate **8100/tcp** network port in Home Assistant. It is disabled by default, and its listener starts only when a password is configured. Direct HTTP should be used on a trusted LAN; use HTTPS through Home Assistant Ingress or an HTTPS reverse proxy for remote access. No port forwarding is required for Ingress.

## Moneyhub / WPS LifeStage import

Version 0.5.0 moves the earlier Settings connector into **LifeStage & transactions**. Existing 0.4.0 downloaded accounts and transactions are copied into the new import tables once; original tables remain available for recovery. The normal financial snapshot history is preserved.

Open **LifeStage & transactions** in the app. Either enter your LifeStage email and password there, or configure these optional Home Assistant add-on settings and restart:

```yaml
lifestage_email: "your-email-address"
lifestage_password: "your-LifeStage-password"
```

Then choose **Connect LifeStage**. Configured credentials are always used for connecting and reauthenticating. Email/password fields appear only when no complete saved login is configured. Enter the requested two-factor code in the app. Credentials entered directly in the app are used for that login only; the optional add-on settings persist in Home Assistant's configuration. Neither is included in financial JSON exports. Session cookies, the CSRF token and the device ID are stored in a permissions-restricted file beside the database so sessions can survive app restarts. Home Assistant backups of configuration/share can contain these secrets. **Disconnect** removes the saved session and disables background sync while retaining imported records. It does not erase credentials you chose to save in the add-on configuration.

Choose a transaction date range and press **Sync now**. The default is 90 days, and a request may cover up to ten years. The app reads all provider accounts, including closed accounts, plus transactions in overlapping monthly windows. Account responses, including holdings when present, and original transaction fields are retained for export. The screen shows current balances and a searchable, paginated transaction list. Repeat pulls refresh matching provider IDs rather than adding duplicates. Pending and foreign-currency records are retained; explicitly deleted provider records are retained in backup data but hidden from the list. Missing transaction rows are not assumed deleted. After a complete successful pull, source accounts missing from the full account inventory or explicitly marked deleted are purged along with their mappings. Closed accounts still listed by LifeStage remain. Unnamed tax placeholders with no bank, balance or balance date are excluded; genuine zero-balance accounts remain. Historical transactions and local Money Locations accounts and snapshots are retained; transactions from purged accounts may show an unknown source account. The app does not infer a match when the provider issues a new ID for a posted transaction replacing a pending one.

The whole pull is validated before accounts, transactions and the last-sync marker are committed together. A network failure, invalid record or unrecognised pagination metadata leaves the previous imported records intact. The importer does not assume that the provider holds a complete history; the displayed range is the requested interval, not a guarantee of statement completeness. Use another date range to refresh older entries. Provider history coverage and long-term session lifetimes have not been established.

**Sync daily** is optional. It pulls the latest account balances and transactions since the previous successful pull with a seven-day overlap. It uses the saved session. If that expires, the app reports that you need to reconnect. Even with saved credentials, it does not repeatedly send automatic login/2FA requests. Choose **Reauthenticate** to use configured credentials again, or the login form when no saved credentials are configured.

Map LifeStage accounts to existing Money Locations accounts explicitly. One source maps to one local account, and duplicate local mappings are rejected. Check mortgage/card balance signs; reverse them only where needed to make debts negative. Mapping does not change account classifications, historic snapshots or inactive Charlotte accounts.

**Create today’s draft from mapped balances** populates a new draft for today using mapped, open GBP accounts. Properties and foreign-currency accounts are not used for financial snapshot balances. An existing snapshot for today is never overwritten. Source balance dates remain visible, because a newly fetched balance may still be old. Confirm each imported balance and complete all income, contributions, withdrawals, interest, pension relief and other adjustments before finalising. Transactions do not automatically classify income, spending or investment flows, and mortgage accounting remains unchanged.

Complete JSON export/restore includes imported records and mappings, with atomic restoration and a recovery checkpoint. Older snapshot-only exports retain existing provider records and drop any mappings whose local accounts no longer exist. Restore accepts files up to 100 MB. Background sync is disabled after restoring a backup that includes provider data until enabled again. Run one Money Locations instance per household shared-data folder.

This is an unofficial read-only integration using the website protocol verified on 8 October 2026. Only the login endpoint is posted to; account and transaction endpoints are fetched. It does not trigger payments, edit transactions or change bank connections. It needs no browser automation, CSV export, extra Python packages or paid Moneyhub API access. Use Home Assistant's HTTPS Ingress access when entering credentials remotely.

## Income sources and financial colours

Remove an income source in **Backups & settings** to stop offering it in new check-ins. Previously recorded income remains attached to its original snapshot. Empty placeholders are removed, so unused test sources disappear from existing drafts too.

Positive financial values are green, negative values red, and zero or unavailable values neutral. This also applies to percentages, imported LifeStage balances/transactions and editable financial inputs. The slate and blue app theme keeps these colours distinct from navigation and buttons.


## Trading 212 read-only snapshot import

In Home Assistant, open Money Locations > Configuration. Generate separate API key/secret pairs in Trading 212 for Invest (GIA) and Stocks & Shares ISA, with read access to account data and historical orders, transactions and dividends. Do not enable trading or order-management permissions. Enter the pairs in `trading212_gia_key`, `trading212_gia_secret`, `trading212_isa_key` and `trading212_isa_secret`. Restart. Never put keys into a snapshot or source control.

The matching Money Locations accounts must be active Stocks accounts with wrapper None (GIA) or ISA (ISA). A unique account containing Trading 212 in its name is detected automatically; otherwise enter the exact ledger account name or ID in `trading212_gia_account` or `trading212_isa_account`. Verify the keys were generated in the intended account.

Starting today's check-in (including the LifeStage draft path) reads the API account total and period history. API balances override LifeStage only for successfully matched accounts, and require confirmation. Historical-date drafts are not populated with live values. The previous final snapshot's fetch timestamp is the lower boundary when available; otherwise the previous date is treated as end of day (opening snapshot: today's history). This is a current balance, not an end-of-day statement. Trades, cash movements and dividends are retained for review in the draft. Cash deposits and withdrawals are prefilled only when all transaction types/currencies can be classified conservatively; transfers and unknown types require manual review. Buys/sells, dividends, fees and interest are never counted as new contributions. All income and flows still require your review. The account balance includes broker cash, so do not also track that cash separately.

History pagination is bounded (20 pages per endpoint, 25-second request budget per account); failures and incomplete history are displayed in the draft, not treated as zero. To retry, discard and recreate an unfinished draft; retain any manual inputs first. The SIPP is not supported by Trading 212's public API; keep using LifeStage if available or manually record it. No orders can be placed by this integration. API keys stay in Home Assistant configuration, not ledger exports.

## Payslips and pension invoices

Documents opens original files in OneDrive. Search uses the filename. The date is the OneDrive modification date, which can differ from the pay period. The tracker only retrieves metadata and never changes files or ledger figures.

1. In [Microsoft Entra app registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade), register Money Locations for organisational accounts and personal Microsoft accounts. Under Authentication enable **Allow public client flows**. No client secret or redirect URL is needed for device sign-in.
2. Under API permissions choose Microsoft Graph delegated **Files.Read** and **offline_access**. Remove unused default permissions. Microsoft grants read access across your files. The app lists only the two configured folder trees and skips remote shortcuts. Use dedicated folders because anyone who can access Money Locations can see their filenames and links.
3. In the Home Assistant add-on configuration set `onedrive_client_id` to the application (client) ID. Set `onedrive_payslips` and/or `onedrive_pension_invoices` to paths relative to My files, for example `Work/Payslips` and `Work/Pension invoices`. Leave unused paths empty. Save and restart.
4. Open **Documents**, select **Connect OneDrive**, enter the displayed code at Microsoft, check the app name and permissions, then return and choose **Check sign-in**. Choose a document type to list its files, including subfolders. Select **Refresh** to check for changes. Opening a link requires access to the original file in your browser.

The refresh token is stored in private add-on data and may be included in Home Assistant backups. Protect these backups. Money Locations ledger exports exclude the token. Disconnect removes the local session. To revoke consent at Microsoft, remove the application's access from your Microsoft account too.
