# Snack Bar POS for Avigilon Alta Video

A browser POS simulator. Each click on an item is sent to Alta Video at once,
and paying sends the total. It uses Alta's native point-of-sale integration.

    Browser  ->  server.js on your computer or Azure  ->  Alta Video POS webhook

The server keeps the Alta token out of the browser. On your computer it accepts only local connections.
On Azure it is public: anyone who has the address can send transactions to your Alta Video.

## 1. Set up Alta Video

POS integration is a licensed feature. The POS tab is visible only with a suitable license.

1. Open **Devices > POS**, add a POS system and give it a name.
2. Copy the **HTTP POST URL** and the **TOKEN**. The token is shown only once.
3. In the POS tab, add a POS device. Choose a **POS ID** (for example `snackbar-01`), select the
   POS system and device group, then assign the associated camera.

## 2. Run the dashboard

Requires Node.js 22.1 or later. There is nothing to install with npm.

1. Copy `.env.example` to `.env` and fill in the three `ALTA_` values.
2. Run `node server.js`.
3. Open http://localhost:3000

With the three values empty it runs in demo mode and sends nothing.

### Or run it on Azure App Service (Linux, Node)

1. In the web app, open **Settings > Environment variables > App settings**. Add `ALTA_POST_URL`, `ALTA_TOKEN`,
   `ALTA_POS_ID`, `CURRENCY` and, if you want, `CASHIERS`. Click **Apply**. Do not add `PORT`: Azure sets it.
2. In **Settings > Configuration > General settings**, turn on **Always On** (otherwise the keepalive to Alta Video
   stops when nobody uses the page).
3. On your computer, run `npm run package` in this folder. It creates `alta-pos.zip` one folder up, without `.env`.
4. In the Azure portal, open **Cloud Shell** (Bash), upload `alta-pos.zip` and run:

       az webapp deploy --resource-group Alta-video-pos-simulator --name alta-video-pos-simulator --src-path alta-pos.zip --type zip

5. Open the web app's default domain.

To update the app, repeat steps 3 and 4. If it does not start, look at **Monitoring > Log stream**.

## 3. Use the till

| Button | What Alta Video receives |
|---|---|
| A product, or + | `1 x Coffee` with its price, at once. The first one also opens `RECEIPT #...` |
| ✕ or - on a line | `VOID LINE 1 x Coffee`, at once |
| Pay, then cash or card | `SALE #...`, any discount, `TOTAL`, payment type |
| Void sale | `VOID SALE #...`, any discount, `VOIDED TOTAL` |
| Refund | `REFUND #...` for the current sale, marked `NO RECEIPT` |
| Orders > Refund | `REFUND #...` with the original receipt number and its items |
| Hold / Held | `HOLD #...` when a sale is parked, `RESUME #...` when it continues |
| No sale | `NO SALE #... - drawer opened` |

Receipt headers, voided lines and drawer openings end with the cashier, for example `VOID SALE #... - Cashier Anna`,
so you can search for one person's voids and refunds. Set the names with `CASHIERS` in `.env`. Use made-up ones.

Items are not repeated when you pay, so each appears once in Alta Video.
Only items that Alta Video accepted are added to the basket. Reloading the page
clears Orders and abandons open and held sales.
Amounts are always positive: the text says whether it is a sale, void or refund.

## 4. See the transactions

- **Video view > Layers > Show POS events** on the associated camera
- **Search > Point of Sale**, by text or price

If events are found by search but do not show over live video, try `TIME_OFFSET_MS=3000` (in `.env`, or in the
app settings on Azure). It stamps each line 3 seconds later. 0 turns it off.

"Accepted" in the dashboard means that Alta Video answered with a success code. Confirm in Alta Video
that the event appears: a wrong POS ID may still be accepted.

Failed transactions are not retried. Click the item, or the pay button, again. After a timeout, check
Alta Video first, because it may already have received the receipt.

## Change items

Edit `catalog.json` and restart. Images live in `public/img` (PNG, JPG, WebP or SVG), so you can use your own photos.
Never put card numbers or personal data in item names.

Product photos are public domain; sources are in `public/img/CREDITS.md`.

Test: `node --test`
