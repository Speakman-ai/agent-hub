# Production mail

How the production app of a self-running project sends a sign-in link, a password reset or an announcement. Every mail goes through the mail relay, a machine of its own beside the [production edge](production-edge.md).

Off by default. Without `enable_production_mail` in Terraform nothing of it exists, apps get no access and the Hub watches nothing. Test mail works without it, and only its hourly deletion runs. Projects created without the self-running option get none of it either way.

```mermaid
flowchart LR
  A["App on a production host"] -->|"port 8025, own token"| R["Mail relay"]
  E["Edge"] -->|"port 8026, unsubscribe links"| R
  R -->|"held request, reports"| H["Hub"]
  R -->|"its role alone"| S["Amazon SES"]
  S -->|"bounces, complaints"| Q["SNS topic, SQS queue"]
  Q --> R
  T["Pull request or QA environment"] -->|"token of its own"| K["Test mail in the Hub"]
```

## Why a relay

Apps are written by agents. With credentials of the mail service an app could mail anyone, and nobody could hold an announcement for approval, count a limit or honor an unsubscribe. So the app gets a token for the relay, and only the relay's machine role may use the mail service. The Hub has no right to it either, and the owner's Gmail is not involved: the relay is a program of its own that contains nothing of the Hub's Google connection.

The relay keeps its configuration, queue, lists and limits on its own disk. While the Hub is away sign-in mail goes out, unsubscribing works, and announcements wait.

## For apps

The live app gets `MAIL_API_URL` and `MAIL_API_TOKEN`. The compose file has to pass them on:

```yaml
services:
  app:
    environment:
      MAIL_API_URL: ${MAIL_API_URL:-}
      MAIL_API_TOKEN: ${MAIL_API_TOKEN:-}
```

Do not list them under `secrets:` of the `preview` block. Builds get placeholders; the real values are put in when a production host starts the app. An app built before email was turned on needs a new build. Pull request and QA environments get the same two variables, which lead to the test mail below.

Each request has the header `Authorization: Bearer <MAIL_API_TOKEN>` and a JSON body. Errors have `error` and `code`.

| Request                          | Body                                                   | Answer                                                          |
| -------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------- |
| `POST /v1/messages`              | `to`, `subject`, `text` and/or `html`, optional `from` | 202 with `id`. One recipient                                    |
| `GET /v1/messages/<id>`          |                                                        | `state`, such as `sent`, `delivered` or `bounced`, and `detail` |
| `POST /v1/subscribers`           | `email`, `consentedAt` (ISO 8601)                      | 201, or 200 when already there                                  |
| `DELETE /v1/subscribers/<email>` |                                                        | 204. For a switch in the app's own settings                     |
| `POST /v1/announcements`         | `subject`, `text`                                      | 202 with `id` and `recipients`. Waits for a person              |
| `GET /v1/announcements/<id>`     |                                                        | `state`, `sent`                                                 |

The test sink answers the four that change something; it has no `GET`.

**Sender.** Without `from`, mail comes from `<project>@<apps base>`, or from `noreply@<custom domain>` once that domain has passed. Announcements come from `<project>+news@<apps base>` or `news@<custom domain>`. `from` may be any address at the custom domain. Nobody receives answers to the built-in address, so the text should name another way to reach the owner.

The sender is checked again at every try to send, against what the relay knows then. When the app cannot use the domain any more, because it was removed, went to another project, or a record or SES's confirmation is missing, a mail that was accepted with it goes out from the built-in address. It is not dropped, because somebody may wait for it to sign in, and it never goes out from the lost domain. The mail's `detail` and the Email page say so. Announcements get their sender only when they go out, so one that waited for approval follows the same rule.

## Rules

| Rule                                                                                    | Refused with                                      |
| --------------------------------------------------------------------------------------- | ------------------------------------------------- |
| A transactional mail has one recipient                                                  | `invalid_request`                                 |
| 500 transactional mails per app and UTC day (`production_mail_daily_limit`)             | `daily_limit`                                     |
| 20 transactional mails to one address in 24 hours                                       | `recipient_limit`                                 |
| The same subject and text to more than 50 people within an hour                         | `looks_like_an_announcement`                      |
| Nothing to an address that bounced for good or complained                               | `recipient_suppressed`                            |
| A custom domain sends once its records and the mail service's own check passed          | `sender_domain_not_ready`, naming what is missing |
| An announcement goes only to the app's subscribers, and each one waits for a person     | `no_subscribers`                                  |
| Who unsubscribed by the link cannot be added again by the app                           | `unsubscribed`                                    |
| 1000 new subscribers per app in 24 hours, also when removed again; 3 open announcements | `subscriber_limit`, `too_many_announcements`      |
| 20 requests per app and second                                                          | `too_many_requests`                               |

Announcement mails are limited to 2000 per app and day (`production_mail_announcement_limit`); the rest of a longer list follows on the next days. They pause once the account has used half of its daily quota, counting what went out since SES was last asked, so that sign-in mail has room.

**Announcements are plain text of at most 1500 characters**, because the approval in the inbox shows all of it and what is sent is what was read. The relay adds an unsubscribe link. Who gets it is fixed when it is submitted: people added while it waits are not in it, people who left are skipped. The kind is `app_announcement` on the project's always-ask list. While the self-running option is turned off nobody is asked, and it waits on the Email page. An owner who takes the kind off the list gets announcements sent without a question. That is checked once more right before the relay is told to send, which is the last moment the Hub can hold one.

**Stops.** Over 30 days, more than 0.1% complaints (at least 2) or more than 5% bounces (at least 10) stop the app's announcements, also those that wait. The owner gets one notice. Transactional mail goes on. An Admin allows announcements again on the Email page, and counting starts anew. 0.1% is what Amazon SES and Gmail ask senders to stay below.

### What this cannot do

- **It does not verify consent.** The app says that a person agreed and when. A list the app made up would be accepted. What bounds it: 1000 new addresses a day, a person who sees the recipient count before each announcement, and the stop at the complaint rate.
- **It cannot tell whether a transactional recipient is a user of the app.** A first sign-in or confirmation mail always goes to an address nothing is known about, and an app that had to register it first could register anyone. The limits above bound that.
- **An app can call an announcement transactional.** One recipient per mail, the daily limits and the check for the same text bound that. A text that is worded differently for each person is not recognized.
- **Gmail sends no complaints to SES.** The measured rate is too low where many recipients use Gmail. The operator can add the domains to Google Postmaster Tools.
- **All apps share one SES account.** Too many bounces or complaints of all apps together make AWS pause the account, sign-in mail included.
- **Laws on commercial mail** can ask for more than an unsubscribe link, such as a postal address in the text. That is for whoever approves it.

## Unsubscribe

Each announcement carries `List-Unsubscribe` with one HTTPS address and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), and the same link in its text. One POST to it unsubscribes with no sign-in, cookie, redirect or question. Opening it in a browser shows a button and changes nothing, because spam filters open every link. The page also offers to subscribe again, which only that person can do.

The link is `https://<project>.<apps base>/_mail/unsubscribe/<token>`, also for an app with a custom domain: that address stays the app's as long as the project exists. The edge passes the path on to the relay on every address of the app, before any redirect, so the app cannot ignore it or be down for it. An app cannot use paths under `/_mail/unsubscribe/` itself. These requests are not logged.

## Custom domains

The sender records appear beside the domain's own under Project settings, **Web address** and **Email**: three CNAME records for the signature (DKIM), MX and TXT for `bounces.<domain>` (SPF), and a DMARC record. A DMARC policy the domain already has counts. They are looked up with the domain, every ten minutes while one is missing, or at once with **Check now**. Until all are found and SES confirms the domain, mail goes out from the built-in address, and a mail that asks for the domain is refused.

While a new custom domain is to replace a live one, its sender records appear once it is live. A domain that this AWS account already uses at SES for something else is refused.

## Test mail

Pull request and QA environments send nothing. Their variables lead to the Hub (`/api/mail-sink`), which keeps what would have been sent for 7 days, at most 100 mails per environment. It is on the Email page and in `testMail` of `GET /api/projects/<id>/production/email?environment=pr-12` (`qa-<commit>` for QA), so QA can follow a sign-in link. The two variables are set last, so what an environment copied from elsewhere never wins. The live app's access is in no store it could be copied from. Announcements are kept at once, without a question. On a Hub without a public address test environments get no mail variables.

## What is recorded

The Hub keeps kind, recipient, result and times of each mail for 40 days, and shows recipients masked. It keeps no subject and no text, except the text of an announcement until it ended. The relay drops a mail's text as soon as SES took it. No address and no text is written to a log. The relay keeps the address of everyone who was sent an announcement as long as the app exists, also after they left or the app took them off: the links they got have to go on working. Someone the app takes off before that is deleted. The limit on new subscribers is counted from times alone. A deleted project's records go at once from the Hub and after 7 days from the relay, which refuses its token at once.

## For code that builds on it

In `server/preview/production-email.ts`:

- `submitAnnouncement({ project, subject, text, askedBy })` puts an announcement up for approval and returns its id. It is sent once a person allowed it. `readAnnouncement(id)` says how it stands.
- `appMailFigures(projectId, from, to)` gives mails sent by kind, refusals, bounces, complaints and a stop. Records reach back 40 days.
- `mailStatus({ orgId, projectId })` says whether an app can send, and why not.

## What each layer is for

| Layer                                                               | Where                                          | What it stops                                               |
| ------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------- |
| One address and port open from apps                                 | host firewall and network ACL of the pool      | An app reaching anything else in the VPC                    |
| A token per app; the relay has only its digest                      | `server/mail-relay/relay.ts`                   | One app sending as another                                  |
| Links on a port of their own, open to the edge alone                | `modules/production-mail`                      | Visitors reaching the port for sending                      |
| Relay's network ACL denies the VPC                                  | `modules/production-mail`                      | Someone on the relay reaching the Hub, a host or a database |
| Only the relay's role may use SES, never with the Hub's own domains | `aws_iam_role_policy.mail`                     | An app, an agent or the Hub sending past the rules          |
| Bounces come through a queue only SES's topic writes to             | `aws_sns_topic_policy`, `aws_sqs_queue_policy` | A forged complaint. There is no webhook                     |

Between a host and the relay requests are plain HTTP inside the VPC, as between the edge and an app.

**If the relay's disk is lost**, so are the subscribers and who unsubscribed. Announcements that waited fail with a reason. Before apps add their users again, tell their owners: someone who unsubscribed by the link would be added too. Take a snapshot of the volume `<project>-production-mail-state` before you replace it on purpose.

## Setting it up

The operator does this once per Hub. Nothing of it is for an agent.

1. **Turn the [pool](production-host-pool.md) and the [edge](production-edge.md) on first.**
2. **Publish the relay image.** `docker build -f ops/mail-relay/Dockerfile .` builds it. After `enable_production_mail` is applied with `manage_ecr_public_repositories`, the release workflow pushes it as `agent-hub-mail-relay:<hash>`. For the first apply, push it by hand or apply the repository alone with `-target`.
3. **Set `enable_production_mail` and `production_mail_image_uri` and apply.** This verifies the apps base at SES with its DKIM, SPF and DMARC records in the Route 53 zone. Look at `aws sesv2 get-email-identity --email-identity <apps base>`: if `SigningHostedZone` is not `dkim.amazonses.com`, set `production_mail_dkim_zone` to it and apply again.
4. **Ask AWS for production access**, in the SES console of the same region under **Get set up**. A new account is in the sandbox: 200 mails a day, one per second, and only to addresses verified there. AWS answers within a few days, and wants to know how you handle bounces and complaints: this page says it. No code can do this step. Until then the Email row of each project's Setup list says so.
5. **Give the Hub its settings.** The release sync brings the non-secret ones. Add `AGENT_HUB_PRODUCTION_MAIL_TOKEN` to its `.env` from the secret `agent-hub/<project>-production-mail-token` and restart it.
6. **Replace the production hosts** that ran before: the opening in their firewall comes with a new machine. End them one at a time in the EC2 console; their apps move.
7. **Build apps again** that should send mail.

`terraform init -backend=false && terraform test` in `ops/terraform` plans all of it with no account. A new `production_mail_image_uri` replaces the machine. The disk stays; apps get no answer from the relay for the minutes until the new one runs. `journalctl -u agent-hub-mail` on the relay shows what it does.

## Checking it by hand

This needs a person, a throwaway self-running project whose app sends a sign-in mail, a Hub with all of the above, and an inbox of your own. It has not been run yet, and it is what the tests cannot show: they fake the mail service and send nothing.

1. **Requirements.** Read the pages under Sources again. They change, and the ones here are from 2026-12-30.
2. **One real message.** In the live app ask for a sign-in link to your own address, best at Gmail. Expect it in the inbox and not in spam, from `<project>@<apps base>`, and on the Email page under Latest mail as Sent and then Delivered.
3. **Authentication.** Open the original of that message (Gmail: Show original). Expect `PASS` for SPF, DKIM and DMARC.
4. **Announcement.** Agree to announcements in the app with your address and have the app announce something. Expect nothing in your inbox and a request in the Hub that shows subject, text and one recipient. Allow it and expect the mail.
5. **Signed headers.** In its original find `List-Unsubscribe` and `List-Unsubscribe-Post`, and in the `h=` list of the `DKIM-Signature` with `d=<apps base>` both names. Amazon's documentation does not say that SES signs them, and mail programs offer the button only when it does. If they are missing there, tell whoever maintains this: the relay would have to sign mail itself.
6. **Unsubscribe.** Stop the app. Press Unsubscribe in the mail program, or run `curl -i -X POST -d List-Unsubscribe=One-Click '<the link>'`, and expect 200. Start the app, announce again, and expect that nobody is left to send to.
7. **Bounce and complaint.** Have the app mail `bounce@simulator.amazonses.com` and `complaint@simulator.amazonses.com`. Within a minute expect Bounced and Marked as spam on the Email page.
8. **Without the Hub.** Stop the Hub's container, ask for a sign-in link and expect it. Start the Hub and expect the mail in its list.
9. **From inside.** On a production host, in the container of the app, `curl -m 4 http://<relay>:8026/` and any other private address must fail, and `http://<relay>:8025/v1/messages` without a token must answer 401.

## Sources

Read on 2026-12-30.

- [Google: email sender guidelines](https://support.google.com/a/answer/81126) and [FAQ](https://support.google.com/a/answer/14229414): SPF, DKIM and DMARC, one-click unsubscribe for marketing mail and not for transactional mail, separate addresses for the two, unsubscribes honored within 48 hours, spam rate below 0.1% and never 0.3%
- [Yahoo sender best practices](https://senders.yahooinc.com/best-practices/): the same limits, unsubscribes within 2 days
- [Microsoft: requirements for high-volume senders](https://techcommunity.microsoft.com/blog/microsoftdefenderforoffice365blog/strengthening-email-ecosystem-outlook%E2%80%99s-new-requirements-for-high%E2%80%90volume-senders/4399730)
- [RFC 8058](https://datatracker.ietf.org/doc/html/rfc8058): the two headers, both covered by the DKIM signature; a POST without cookies or sign-in, answered without a redirect
- Amazon SES: [production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html), [enforcement](https://docs.aws.amazon.com/ses/latest/dg/faqs-enforcement.html) (bounces below 2%, complaints below 0.1%), [Easy DKIM](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dkim-easy.html), [custom MAIL FROM](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html), [events](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html), [suppression list](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html), [SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html)
