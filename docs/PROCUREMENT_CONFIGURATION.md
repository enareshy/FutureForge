# Procurement: what each customer's administrator configures

The module ships a generic starting point (the starter template, the shipped workflows, the shipped number formats). Nothing about a customer's own process is built into the code: every customer's administrator sets it up on screen. **Procurement, Setup guide** lists what is set up and what is missing, with a button to the screen for each.

| What | Where (administrator) | Notes |
|---|---|---|
| Who approves requisitions and orders, in what order, at what amounts | Approval setup, approval matrix | Rules combine as the customer chooses (first by priority, most specific, or all). Limits warn, they do not block. |
| The steps and statuses of requisitions and orders | Workflow Engine (the platform's workflow designer) | Rules attach to the status kind, so the customer may rename and add statuses. |
| Delegations, cost centres and budgets, exchange rates | Approval setup | Budgets only warn. |
| Categories, payment terms, tax profiles and codes, default currency, who issues orders | Settings | |
| Starter template (terms, categories, a two-band approval path) | Settings, Starter template | Adds only what is missing; the customer then edits it. |
| **Document numbers** (prefix and digits per kind) | Settings, Document numbers | New in this round. Applies from the next number; issued numbers are never renamed and counters never go back. Each kind needs its own prefix. |
| Receiving tolerances, inspection plans, tolerance review | Receiving and inspection | |
| Three-way match tolerances (price and quantity percent), scorecard weights, order revision threshold | Settings | |
| Vendor documents, the approved vendor list, the lapse rule | Vendors | |
| Vendor portal address, vendor mail on or off, two-factor for vendor users | Supplier portal, Settings | |
| **E-mail delivery** (the customer's own mail server) | Delivery services, Providers | New in this round. See below. |
| Access (who may do what, per department) | Access management | The module's resources are `iam.procurement.*`. |
| EDI partners, vendor price lists | Supplier portal | |

## The customer's own e-mail
Messages to vendors go out through the platform's delivery layer. Until this round the e-mail channel only recorded that a message was queued. It now speaks SMTP.

A customer administrator sets up a provider under **Delivery services, Providers** (type SMTP): host, port, secure (true for port 465, otherwise the connection is upgraded with STARTTLS, which is required), username, from address, reply-to, and the password (kept as a secret, never shown again). **Test** with a recipient address sends one real message and reports the server's answer, so a wrong password or a refused sender shows at once. A provider set up for the customer is used for that customer only and wins over a platform-wide one; the customer then switches "Send mail to vendors" on under Supplier portal, Settings.

Behaviour: a refused recipient or a wrong password is a permanent failure (shown in the mail log and the delivery failures list); a connection problem is retried. The password is passed to the sender on its standard input, never on a command line.

Operator settings (not for customers):
- `DELIVERY_SMTP_ALLOW_PRIVATE=1` lets the SMTP host be on a private network (an on-premise mail relay or a local test mail catcher). Without it, a customer cannot point the platform at private, loopback or link-local addresses, so a customer administrator cannot use the mail setting to probe the platform's own network.
- `DELIVERY_SMTP_DRY_RUN=1` accepts messages without connecting (tests and demos).

Providers other than SMTP (SES, SendGrid, Graph and so on) still only record the message; an SMTP relay is the supported route for now (Amazon SES offers one).

## Setup guide
`GET /api/v1/procurement/setup` returns each item with `done`, `required`, a plain detail and the screen to open. Required: approval rules for requisitions and orders, payment terms, tax codes, and at least one vendor. The rest are choices. It reads only; it changes nothing.

## Tests
`procurement-configuration` (numbering and the guide), `delivery-smtp` (a real SMTP exchange with a separate fake server: delivery, refused recipient, wrong password, closed port, private network refusal, missing settings), and web tests for the guide and the numbering panel.

## Still the customer's to bring
Their own approvers, limits, terms, tax codes and numbering preferences, and an SMTP server (host, login, sender address on a domain with SPF and DKIM). Nothing of this has to be known to us.
