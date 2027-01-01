# The outreach baseline: a site people can find and share

What the Hub makes sure every app of a self-running project has, so that people find it and bring others. A project created without the option has none of this. The items are ordinary tickets in the app's own repository and go through Finalize and QA like any other.

| Item                         | Id                  | What the check of the live site looks for                                                                                           |
| ---------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Landing page with sign-up    | `landing_page`      | the root answers a visitor who is not signed in with a page                                                                         |
| Page titles and descriptions | `page_descriptions` | the landing page has both, not empty                                                                                                |
| Sitemap and robots file      | `sitemap_robots`    | both are there, the sitemap lists the landing page, and neither `robots.txt` nor `noindex` keeps search engines from it             |
| "Made with" link             | `made_with_link`    | the example page named by the entry `made-with-link` of the app's `.agent-hub/features.yaml` opens without sign-in and has the link |
| Invite flow                  | `invite_flow`       | the page named by the entry `invite` exists                                                                                         |

`server/outreach-baseline.ts` is the list, with what each ticket has to say. An entry there becomes a requirement of the launch plan, a row of the setup status and a line of the operations report. Its check goes into `server/outreach-site-check.ts`.

## In a plan

The launch plan delivers each item with a ticket that names `launch:<id>`, or leaves it out with a line in the epic description: `- skip:<id>: the reason`. A plan that does neither, or both, is not taken. The product owner works the same way with `setup:<id>` for items the last check found missing, so a project that was launched before an item existed gets it in its next epic. A later ticket for an item takes an earlier reason back.

The order in an epic of the product owner: problems in production, then critical and high security findings, then setup that is missing or failing, which these items are part of, then bugs, then features. The Hub enforces that everything before features is in an earlier phase than they are.

## Links that are counted

The "made with" link goes to the app's own landing page as `/?utm_campaign=made-with`, the same on every page, so it says nothing about who made the page. Invitation links carry `utm_campaign=invite`.

An invitation by mail is one message to one address through the Hub's mail relay and counts against its limits. It is no way to mail a list.

## The check

The job `outreach-site-checks` looks at each site once after a production deploy that proved healthy, with at most 15 GET requests to the app's own address. It uses the transport of the live site security check: public addresses only, checked again when the name is resolved, and the user agent `Agent-Hub-Security-Check`, by which the Hub's requests can be told from visits. A site that does not answer is tried again after 15 minutes.

It is a job of its own because the security check follows the security schedule, which a person can turn off, and keeps findings. What is missing here is no security finding and no production signal.

Something wrong files one card of the source `outreach_check`. Later deploys that find the same add nothing. A later check that looked at all of it again and finds nothing wrong closes it. One that could not look, for example because the feature map is unreadable, changes nothing. A card somebody works on stays open and goes on standing for the site until its merge. A card a person cancelled or deleted stays away until something else is wrong. A deploy is never rolled back and nothing is paused. An item the app never claimed to have (no entry in its feature map) is missing in the setup status and files no card.

## Checking it by hand with a real app

The tests use stand-in sites. This needs a Hub that hosts apps, and a project launched as in [the launch](launch-run.md).

1. Before the plan is approved, open the epic. For each of the five items find the ticket that names `launch:<id>`, or the line `skip:<id>` in the epic description. The reason has to be true for this app.
2. Wait until the launch is done and the deploy is verified, and two minutes more.
3. Open the built-in address of the app (Launch page or Web address tab) in a private window, signed in nowhere. A page says what the app does, without a sign-in.
4. Follow its link to sign-up and create an account with an address of your own. You end up in the app.
5. In the private window open `/robots.txt` and `/sitemap.xml` at that address. The first has no `Disallow: /`, the second lists the address of step 3 in full.
6. View the source of the landing page. `<title>` and `<meta name="description">` are there and describe this app.
7. If the app has public pages of users: create one, open it in the private window, and follow "Made with". It leads to the landing page, and its address has `utm_campaign=made-with` and no name or id of yours.
8. If the app has invitations: send one to a second address of your own. One mail arrives, and its link lets that person in. Two addresses at once are not taken.
9. Open the Setup tab of the project. Every item is Ready, or Not needed with the reason of step 1. The board has no card "Live site check".
10. Remove the description of the landing page with a small change and let it deploy. Within two minutes of the verified deploy the board has one card that names the description, and the app stays live. Deploy any other change: still one card. Put the description back: the card is closed after that deploy.

It passes when steps 3 to 6 and 9 hold on the trial app without anybody having worked on the site by hand.
