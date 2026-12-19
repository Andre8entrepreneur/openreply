# Varied and paced replies

Answering every comment within a second, with the same few sentences, reads as
spam to the people in the thread and to Instagram. Three settings change that.
None of them is on by default.

**Wordings (per campaign).** The public reply, the opening DM, its "late"
version, the follow prompt and the first line of the DM with the link each take
up to 200 wordings, one per line in the campaign editor. They are dealt like a
shuffled deck: each one is used once before any comes back, never twice in a
row. Only a counter is kept in Redis (one command per message). The content of
the DM with the link never changes, only its first line.

**Delay (per account, Sending Limits page).** Each comment is answered after a
random wait between two bounds. A chosen share of comments can be answered much
later instead. Any answer that leaves more than 8 minutes after the comment,
whatever held it back, opens with the campaign's late wordings. The DM follows
the public reply by 8 to 35 seconds. Taps on a DM button have
their own short wait (60 seconds at most).

**Public reply cap (per account, same page).** Most public replies per clock
hour, dealt out in ten-minute slices. Past it the comment still gets its DM and
the public reply is dropped for good (`DmLog.publicReplySkipped`).

**Catch-up (per account, same page).** With a daily number set, "Process existing
comments" no longer sends the backlog at once: the next 24 hours are cut into
that many slots and each missed comment gets a random moment in its own, newest
first (Instagram accepts a DM for 7 days after the comment). What does not fit
waits for the next catch-up. Only people who never got the DM are taken. The
endpoint also accepts `since` and `limit`.

The delay is applied when a comment is queued, by the web app. The wordings and
the cap are applied by the worker. Deploy both.
