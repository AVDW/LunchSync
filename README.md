# LunchSync

A little robot that logs into your CommBank NetBank, grabs your latest transactions from everyday savings, mortage or credit card accounts and tidily files them into [Lunch Money](https://lunchmoney.app) for you. No copy-pasting a bunch of CSVs at 11pm. No "I'll do my budget on the weekend".

It runs entirely on your own computer.

---

## The part you and I actually care about: your data

Let's get the trust thing out of the way because it's a banking password and you're right to be suspicious about it, I know I absolutely would be too. I barely trust any other project out there which is why I built my own.

**Everything happens on your machine.** This isn't a website you log into. There's no LunchSync server. Nothing phones home to me or my mum. The script opens a browser *on your computer*, logs into the bank *from your computer* and sends the results straight to *your* Lunch Money account. That's it. I don't even collect analytics of any kind.

**There are exactly two places your data goes** and you already trust both of them:

1. **CommBank** - it's your bank. You're literally just looking at your own account.
2. **Lunch Money** - the budgeting app you chose and that you're putting this data into on purpose.


**Your bank password is optional.** You can run this without ever typing your NetBank password into the script. It'll just pop open a browser and let *you* log in by hand (NetCode app and all), then the script will take over from there. The script never sees your password in that mode. If you *do* save your credentials for convenience, they live in a single file (`.env`) on your computer that never leaves it and is deliberately hidden from any code sharing (see below).

**The CSV files get deleted instantly.** When it downloads your transactions, it reads them and then immediately shreds the file. Nothing piles up in your Downloads folder waiting to be found.

**No login is ever left behind.** The browser it drives is throwaway. It runs in memory and vanishes the moment it's done. No cookies, no saved bank session, no remembered password sitting on your disk between runs. The trade-off is you log in fresh every single time. That's not a bug, your bank session never outlives the running script because that's how the great engineers at commbank have designed it, I can't blame them too much for good practices.

**Nothing secret ever gets shared by accident.** The project is set up so that your password file, downloaded statements and logs are all *excluded* from being copied or uploaded anywhere. If you (or I) ever share the code, your secrets stay behind and remain safe.

**You can read the whole thing.** It's about 470 lines in one file (`sync.js`). It's not obfuscated, it's not minified, there's no mystery binary. If you know someone technical, hand it to them and ask "is this sketchy?", the answer will be no.

> *If you're beyond believing that this won't take all your data then this probably isn't for you and that's a completely sane place to be. Go forth and export and copy-paste your CSVs by hand with my blessing.*

---

## What you need before starting

- A computer (Mac or Windows).
- A CommBank NetBank login.
- A Lunch Money account.
- About 15 minutes for first-time setup. After that it's basically zero effort.

You'll also need [Node.js](https://nodejs.org) installed (it's free, it's the thing that runs the script). If you don't have it, download the "LTS" version from that link and click through the installer like any normal app.

---

## Setup (do this once)

Open the **Terminal** app (Mac: press `Cmd+Space`, type "Terminal", hit enter). Then copy-paste these lines one at a time:

```bash
cd ~/Projects/LunchSync
npm install
```

Next, set up your settings file:

```bash
cp .env.example .env
```

Now open that new `.env` file in any text editor and fill in the blanks. Here's what each one means:

| Setting | What to put |
|---------|-------------|
| `COMMBANK_CUSTOMER_NUMBER` | Your NetBank client number. **Leave blank if you'd rather log in by hand each time** (more private, slightly more effort). |
| `COMMBANK_PASSWORD` | Your NetBank password. Same deal, **leave blank to log in manually.** |
| `LUNCHMONEY_API_KEY` | Your Lunch Money key. Get it from [my.lunchmoney.app/developers](https://my.lunchmoney.app/developers) and click "Request API Access", copy the long string. |
| `LUNCHSYNC_ACCOUNTS` | Which accounts to sync. Format below. |

For `LUNCHSYNC_ACCOUNTS`, you're matching a bank account to its slot in Lunch Money. The format is `accountNumber:assetId`, separated by commas if you have a few:

```
LUNCHSYNC_ACCOUNTS=012-123 1001 1234:111111,5512 3456 7890 1234:222222
```

- The **account number** is the text exactly as NetBank shows it in your account list.
- The **asset ID** is the number Lunch Money uses for that account (you'll find it in the account's settings page URL in Lunch Money).

> Tip: if you're not sure of the exact account text, just run the first sync and it'll tell you if it can't find an account and you can fix the text to match.

---

## Running it

**First time** (so you can handle the login / approve the NetCode prompt):

```bash
npm run sync
```

A browser window will open. If you saved your password, it'll log in and you may just need to approve the NetCode prompt in your CommBank app. If you left the password blank, log in yourself in that window. Then sit back, it'll click through your accounts, grab the transactions and file them into Lunch Money. Done.

**Every time after that** and this is optional, the command below has no window and runs in the background, you can also continue with the command above.

```bash
npm run sync:headless
```

**Want to look before you leap?** Run a dry run. It logs in and reads your transactions exactly like a real sync, but instead of sending anything to Lunch Money it just prints the first few so you can sanity-check the amounts and signs (money out should show as a positive "debit", money in as a negative "credit"). Nothing is sent, nothing is saved.

```bash
npm run sync:dryrun
```
---

## "Do I have to log in every time?"

Yes and on purpose. CommBank only hands out a login that dies the second the browser closes and this tool throws that browser away after every run anyway so nothing lingers on your disk. So every sync is a fresh login, customer number, password and a NetCode tap in your CommBank app. A few seconds and your bank session never outlives the run. That's the deal we're making for the privacy. I might revisit this in the future though.

---

## Can I make it fully hands-off?

Not really and that's CommBank's doing, not mine. Because every run needs a fresh NetCode tap on your phone there's no "set it and forget it forever" mode. A scheduled job would just sit there waiting for a tap that never comes. So this stays a thing you kick off yourself when you want it open the terminal, run one command, tap to approve. Thirty seconds tops. The upside is the same reason it can't be fully automatic, nobody including a background robot gets into your bank without you physically approving it. But also like I mentioned, I may revisit this in the future.

---

## When something breaks

It's a script poking at a bank website and bank websites change their layout sometimes. If a sync fails:

1. Run the visible version (`npm run sync`) and watch what the browser does, you'll usually spot where it got stuck.
2. The error messages try to be helpful and tell you what to check (wrong account name, login expired, etc).
3. If amounts ever show up backwards (money in looks like money out), do a `npm run sync:dryrun` first to confirm the signs, then open an issue — the sign conversion lives in one spot (`toV2Amount` in `transform.js`) and is covered by tests, so it's an easy fix.

---

## The future

CommBank may eventually get proper first-class support in [Lunch Flow](https://www.lunchflow.app/changelog), which would make this whole script unnecessary and one of the main reasons why I built script. When that day comes, you can happily retire LunchSync and switch to the no-fuss official option. Until then enjoy the magic data sync.
