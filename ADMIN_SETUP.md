# breus-ug administrator setup

The administration page is `admin.html`. It shows customer names, phone numbers, referral codes, balances, daily earnings, account totals, and join dates. It deliberately never returns password hashes or credentials. The API checks the administrator role on every administrative request; hiding the page URL is not the security control.

## Run the API

The Pages site is static, so account monitoring requires the Node API to run on a server with persistent storage. Install dependencies and configure environment variables before starting:

```sh
npm install
export JWT_SECRET="$(openssl rand -base64 48)"
export ADMIN_PHONE="+256700000000"
export ADMIN_PASSWORD="use-a-unique-password-of-at-least-12-characters"
export FRONTEND_ORIGIN="https://benlie529.github.io"
npm start
```

Use a persistent disk for `breusug.db` in production. Set `DB_PATH` to its location if needed. Keep `JWT_SECRET`, `ADMIN_PASSWORD`, and database backups private. The configured admin phone/password creates the initial administrator account; on later starts those credentials reset that account's password to the configured value. Do not expose the API without HTTPS.

## Connect GitHub Pages

Open `https://benlie529.github.io/Breus-ug/admin.html` and enter the deployed API base URL, including `/api` (for example `https://api.example.com/api`). The value is stored in this browser and reused by the login and registration pages. For a same-origin deployment, leave the API URL empty. Configure `FRONTEND_ORIGIN` to the exact Pages origin above so browser requests are allowed.

## Note about existing accounts

The API adds `username` and `role` columns to the existing SQLite users table when it starts. Existing accounts remain customer accounts, and older accounts without a username display as “Customer.” New registrations store the provided username. Existing phone/password accounts continue to work.
