---
name: play-app-improve
description: Use only on a Play app improve issue, after the same working app is Done. Do not use it while the app is still being matched to the source.
---

# Play app improve

The same working app already exists. This issue makes it better where reviews are unhappy. It does not rebuild the app, and it does not add a job the source app does not have.

The source issue is named in the description. Its `flows.md` is the list of jobs that already work. Every one of them must still reach `done_when` when this pass ends.

Follow the `play-app` skill for the phone, the ask, the mocks, and the rule against copying secrets or bypassing a store check. This skill is the only place reviews are read.

## complaints.md

Write it on this issue. Cluster the 1- and 2-star reviews into complaints. Keep every cluster that describes a different problem. For each one: how many reviews mention it, a few quotes, the kind, and the flow in the source `flows.md`.

- Price. People paying anyway is demand. Do not make the app cheaper, and do not remove the paywall.
- Bug. Crashes, lost data, or a job broken after an Android update. Fix that job and keep the data.
- Product. Too many steps, ads in the middle of a task, a feature people keep asking for. A shorter path is allowed only for the flow the complaint names.

Read 3-star reviews on their own and list the missing pieces. Read 4- and 5-star reviews once and list what people love. A love must still reach `done_when`.

If the reviews are mostly happy, or the only complaint is price, write that and move this issue to Done. Do not change the app.

## What changes

Change only a flow `complaints.md` names. Before a screen changes, name the complaint. If it names none, stop and move this issue to Improve gate.

Do not remove a paywall, a login, or any other job because a review dislikes it. A price complaint stays a paywall. A login the source app has stays a login.

Do not copy decompiled classes, resources, or keys. Do not bypass Play Integrity, licensing, or a signature check.

## Check

Run each complaint flow and every flow in the source `flows.md` until `done_when`. A complaint fails if the old problem is still there. A flow fails if `done_when` is gone. Fewer taps are required only when that complaint said the path was too long.

Set `app.round` on this issue. Rounds 1 through 4 go back to Improve build. Round 5 goes to Improve gate. A pass moves to Done. Do not open another issue.

A person moves a finished issue to App support, App content, or App store for one pass. Those passes draft replies, hooks, and listing text. They do not send, post, or submit.
