# TableQR: multi-tenant QR ordering

Needs Node 22.13 or newer.

    npm install
    node server.js add spice-hut "Spice Hut"    # prints staff key and webhook secret
    npm start

1. Open http://localhost:3000/t/spice-hut/staff, sign in, add dishes, make a table QR.
2. Open that table's menu and order.
3. Demo payment, in a second terminal: `node server.js pay spice-hut <order ref>`

To scan with a phone, set `BASE_URL` to your computer's network address, e.g. `http://192.168.1.5:3000` (same value for `npm start` and `pay`), then make a new QR.

## Real payments (Razorpay)
    RZP_KEY=... RZP_SECRET=... node server.js add my-cafe "My Cafe"
In that restaurant's Razorpay dashboard, add a webhook for `qr_code.credited` to `BASE_URL/webhooks/my-cafe` using the printed secret.

## Architecture
- `data/registry.db`: restaurants and their secrets only.
- `data/tenants/<slug>.db`: that restaurant's menu and orders. No shared tables.
- Separate staff key, session scope, QR secret, webhook secret and gateway account per restaurant.
- Order flow: awaiting_payment → paid (webhook only) → preparing → ready → served.

## Before going live
- Use HTTPS, and set `BASE_URL` and `SESSION_SECRET`.
- Encrypt gateway secrets at rest; back up `data/`.
- Rate-limit login and ordering; expire unpaid orders.
- Add a UPI-app or checkout button: diners can't easily scan a QR on their own screen.
- Live updates are held in memory, so run one server process (or add Redis pub/sub).
