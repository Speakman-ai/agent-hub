# Outreach of a self-running project

An agent drafts how people hear of the app. It sends nothing. Agent Hub sends, after a person approved a draft or inside limits the owner set, and every rule below is enforced by the server. Only a project created with the self-running option has any of this: no other project gets an agent of the role `outreach`, its routes answer 404, and nothing runs. What the site itself needs so that people can find and share it is the [outreach baseline](outreach-baseline.md).

## The pieces

```mermaid
flowchart LR
  T["epic shipped, or schedule"] --> R["run: the agent reads and searches"]
  R -->|"outreach action"| C["checks"]
  C -->|"refused, with the reason"| R
  C --> D["draft"]
  R -->|"page for the site"| K["card on the board"]
  D -->|"approved, or kind off the list"| S["checks again"]
  S --> G["Gmail of the owner"]
  S --> F["form of the directory"]
  S --> E["email of the app"]
  D -->|"a person posts it"| P["sent by a person"]
```

| File                                                             | What it does                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `server/outreach-agent.ts`                                       | who the agent is, and everything that is taken away from it            |
| `server/outreach.ts`, `outreach-inputs.ts`, `outreach-prompt.ts` | when it runs, what it reads, what the API shows                        |
| `server/outreach-drafting.ts`                                    | the `outreach` action, the only way a draft comes in                   |
| `server/outreach-rules.ts`, `outreach-pages.ts`                  | what a draft may not be                                                |
| `server/outreach-send.ts`                                        | asking, approving and sending                                          |
| `server/outreach-ask.ts`                                         | "send without asking" and the always-ask list                          |
| `server/outreach-gmail.ts`, `outreach-directory.ts`              | the two ways out that are not the app's email                          |
| `server/outreach-account.ts`                                     | the Gmail account of now, and the one that was shown                   |
| `server/outreach-fields.ts`, `outreach-submission.ts`            | fields that are never filled in, and what proves that an entry arrived |
| `server/outreach-platform.ts`                                    | all of the outside behind one interface; tests and previews replace it |
| `server/outreach-platforms.ts`                                   | the list of social platforms                                           |

## What the agent can do

It reads pages strangers wrote, so one of them may talk it into something. The worst that can come of it is a bad draft:

- **No tools.** Its CLI runs with `--tools WebSearch --strict-mcp-config`: no shell, no files, no other MCP server. Only Claude Code can be held to that, so the agent does not run on another engine and the page says why.
- **Three actions**: `web`, `browser` and `outreach`. In the browser it opens and reads pages. It cannot click, type or sign in, and the browser has none of the owner's sign-ins.
- **No social platform**, also not to read. Each step, each redirect and the page it ends up on are checked against one list. What it knows of a community there comes from search results, and a draft says when Agent Hub could not check the quoted rules.
- **No API.** The credentials of its sessions get 403 from every route of the Hub.
- **No chats and no tickets.** Only the Hub starts it, and only while a run is open.
- **No records of people.** It gets the goals, what shipped, counts of visits and sign-ups, and what became of earlier drafts. Addresses are left out.

## What a draft may not be

The checks run when the agent hands a draft in, when a person edits it, when it is approved, and right before it leaves. So a draft that goes out without asking passes the same ones.

- Links point to the app's own addresses only, also as plain text such as `example.org`. Each gets a campaign of its own (`outreach-post-3fa91c`), which is how the Sources page and the next run know what it brought.
- Nothing that looks like a secret, and no invisible characters.
- **Message**: one address, one named person, and the public https page the address is on. Agent Hub opens that page and looks. No page on a social platform, and no mailbox such as `abuse@` or `privacy@`. No subject that pretends to be a reply, no urgency, no claim to know the person or that it was written by hand.
- **Community post**: quotes the rules. The text may not be nearly the same as another post of the last 90 days: of the runs of three words in the shorter text, half or more in the other one is the same.
- **Directory entry**: no field for a password, a file, a payment, a phone number, a postal address, a national or tax number or a date of birth. The draft is only the first look: what counts is the page itself, see below.

At most 8 drafts a run and 20 in seven days, and no run starts while 30 wait for an answer.

## Who gets a message

Nobody gets two messages from one project. The address is written down in the same step in which the draft is taken for sending, and that row is unique. The name counts too, so another address of the same person is refused.

If Gmail does not answer, nobody knows whether the message left. Then it is not tried again: the draft becomes `unconfirmed` with a note, and a person looks into the mailbox.

**Replies.** Agent Hub reads the sender line of messages in the threads it started, and nothing else, if the account gave permission to read mail. Any answer closes the person for good, without a judgement of what it meant, and so does the address it came from. Without that permission answers are not shown, and still nobody is written to twice. The agent never answers.

## The lines under a message

The Hub adds them, so no draft can lack them: name and postal address of the sender from the settings, that the message advertises the app and was written with an automated assistant, the page the address is from, and that a reply ends it. Nothing is sent before the settings have a name and a postal address.

## Asking, or not

Three kinds can be sent by the Hub: messages, announcements and directory entries. Each waits for the person the project runs as, in their approvals, for a day at most.

"Send without asking" is not a setting of its own. A kind goes out without asking exactly while it is off the list of actions that always wait for a person: `outreach_message`, `outreach_directory` and `app_announcement`. The last one is shared with announcements the app itself submits, so that two switches cannot say different things about the same mail.

- Only the person the project runs as can take one off, raise a daily limit or change the sender, signed in themselves. Another Admin cannot, here or in the Autonomy settings. An agent or an API key cannot.
- The daily limits (20 messages, 1 announcement, 3 entries) hold for what nobody was asked about, counted at the moment each one leaves, so a lower limit counts at once. Gmail itself allows far more, and the person's own mail needs the rest.
- A pause, a cap or turning the option off holds these. What a person approves goes out all the same.
- **Another Gmail account.** An approval and a request are for the account they name, and "send without asking" for messages is for the one that was shown when it was turned on. When the default Google account of the owner is another one, or cannot send any more, drafts that wait, also for another try, go back and are asked about with the account of now. The permission ends until the owner turns it on again, and a return to the old account does not bring it back.
- **Takeover.** All three are asked about again. What the previous owner approved and was not sent goes back to being a draft, and their mailbox is not used any more.

An approval that lapsed is shown in `lapse`. Only a new approval by a person sends that draft, also after an edit and when its kind goes out without asking. The request for it says why it is asked again.

### At the moment of sending

| What is read anew                                       | Message                                         | Entry                        | Announcement                            |
| ------------------------------------------------------- | ----------------------------------------------- | ---------------------------- | --------------------------------------- |
| who the project runs as, and the always-ask list        | yes                                             | yes                          | yes                                     |
| the Gmail account                                       | yes                                             | yes, it is the contact       | not used                                |
| without asking: option on, no pause or cap, daily limit | yes                                             | yes                          | yes                                     |
| the rules for its content, such as links                | yes                                             | yes                          | yes                                     |
| recipient not messaged before and not opted out         | yes                                             | no recipient                 | by the relay, for each mail             |
| sender in the settings                                  | name and postal address                         | name                         | the app's own sender, by the relay      |
| last time                                               | after the sign-in to Google, before the request | before the button is pressed | before the relay is told that it may go |

**Announcements** wait in the app's email until the mail relay counted the recipients, which can take as long as the relay is away. The Hub keeps with each one whose word allowed it, and asks again each time it builds the relay's configuration (`announcementsToRelease` in `server/preview/production-email.ts`). That is the last place where it can hold one. The relay keeps what it heard on its own disk and sends it also while the Hub is away, so an announcement it was told about cannot be recalled. One that is held ends as "Not sent" in the Email settings, and its draft is asked about again. Announcements the app itself submits are held the same way when the owner puts the kind back on the list, somebody else takes over or the option is turned off. What a person answered to those stands, and a pause does not hold them.

A community post cannot be approved. There is no code that could send one.

## The Outreach page

On the web and in the mobile app, for self-running projects only. `shared/hooks/useOutreach.ts` and `shared/utils/outreachView.ts` hold everything both share.

- A draft shows all that would leave: a message with the lines Agent Hub adds and the Gmail account, an announcement with how many people get it, a directory entry with every field. It is approved only as saved, never with text that is still being typed.
- **Approve all** takes the drafts that were on screen, each in the version that was read. Each approval carries the fingerprint of what was read, and the server refuses it when the text, the sender lines or the Gmail account changed since; such a draft is named. Drafts written in the meantime are not touched, and community posts are never part of it.
- The page offers only what the server takes. Of a person who was messaged before or said no, a draft can only be declined. A state the page does not know is shown by its label, without actions.
- The count in the navigation and in the operations report is everything that needs the person (`needsAttention`). The page shows its two parts: drafts to answer (`toAnswer`) and ones that were tried and not confirmed (`toCheck`). `drafted` is the plain count of drafts in that state, and the page says it too where it is more than `toAnswer`. `server/outreach-attention.ts` decides it. Left out of what needs the person are drafts that go out without asking, also when the daily limit or a pause holds them, and, in the navigation and on the page, drafts the person who looks may not decide about.
- The reason a person gives for declining is in the next run's prompt.
- The server sends `outreach_updated` with each change, also for an answer given in the approvals list, and open pages and the count in the navigation load again.

## Directories

An approved entry is filled in by the Hub without a model, in a browser without sign-ins. That browser sits behind a proxy that lets every request through to the site of the directory only, from the first one on: pages, redirects, scripts, fetches, beacons, WebSockets and other windows. So no script can take the owner's name and address elsewhere. If the page tries to when the button is pressed, the draft says that the entry may not have arrived. Before each field is filled in, the type, the autocomplete hint and the labels of the control are read from the page. What the draft calls it does not count. A forbidden field, one without a label and one of an unusual type stop it. So does a required field the draft lacks, a field that did not take the value, and a button that does not submit that form. It stops before anything is sent when the form is gone, wants an account, a payment or something the entry lacks, sends to another site, or has a CAPTCHA. Then the draft says so and is left to the person. What the page says after the button was pressed is kept with the draft.

A press proves nothing. The entry counts as sent when a request with every field that was filled in, under its name and with its value, chosen option or tick, left the page, the site answered without an error, and the page neither shows the form again nor a new line that says no. Anything else makes the draft `unconfirmed`, with what was seen, and a person looks and marks it. It is never pressed again by itself, since that could make a second entry. A site that says no only in another language, with a normal status and without the form, is not noticed.

## The law

This is not legal advice, and Agent Hub cannot know who somebody is or where they live. The settings say so next to the switch. What the rules above are made for, as of 2027-01-01:

- **United States, CAN-SPAM.** Read on the page of the FTC: it "doesn't apply just to bulk email", it makes "no exception for business-to-business email", and it wants accurate headers and subjects, a disclosure that the message is an advertisement, a "valid physical postal address" and a way to opt out that is honoured within 10 business days.
- **United Kingdom, PECR.** From search results of the ICO's pages, which could not be opened: the consent rule for email does not cover companies, but does cover sole traders and some partnerships. UK GDPR still applies to a named person at a company. The sender may not be hidden, and there has to be an address to opt out.
- **European Union, ePrivacy Directive, article 13.** From search results of EUR-Lex: email for direct marketing needs prior consent of natural persons, and the sender may not be hidden. A judgment of 2026-11-19 (C-528/25) is reported to cover natural persons who act for business purposes as well. So a message to a person in the EU may need consent first, which no check here can see.
- **GDPR, articles 14 and 21.** Not read for this page. The line that says where the address is from, and the one on how to object, were written with them in mind. Check them before relying on that.

## Checking it by hand

This needs a person, and a throwaway self-running project on a Hub with a production edge. The tests send nothing.

1. Connect your Gmail with permission to send, fill in the sender in the outreach settings, and approve a message to an address of your own. It arrives once, from your account, with the lines above, and the draft has its id.
2. Reply to it. Within six hours the draft says so, and a new draft to that address is refused.
3. Approve an entry for a directory you know. Look at the directory and compare what the draft says about it.
4. Open the Gmail account: nothing but those messages was sent.
5. Read a community post and the page it quotes, above all when the draft says that Agent Hub did not check the rules.

## Sources

Read on 2027-01-01, unless noted.

- [FTC: CAN-SPAM Act, a compliance guide for business](https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business)
- [Gmail: limits for sending mail](https://support.google.com/mail/answer/22839): more than 500 mails a day from a personal account stop it for up to 24 hours
- [Google Workspace: Gmail sending limits](https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace): 2000 messages a day, 500 in a trial, read as a summary
- [Gmail API: threads.get](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get) and [scopes](https://developers.google.com/workspace/gmail/api/auth/scopes): every scope that reads mail, `gmail.metadata` too, is restricted
- Search results only: [ICO: business-to-business marketing](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/business-to-business-marketing/), [ICO: electronic mail marketing](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guide-to-pecr/electronic-and-telephone-marketing/electronic-mail-marketing/), [Directive 2002/58/EC](https://eur-lex.europa.eu/eli/dir/2002/58/oj/eng), [Case C-528/25](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A62025CJ0528)
