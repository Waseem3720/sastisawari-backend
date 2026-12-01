# SastiSawari Backend

Microservices backend for **SastiSawari**, fronted by a single API Gateway and backed by PostgreSQL + PostGIS.

## Services

| Service | Port | Responsibility |
| --- | --- | --- |
| `api-gateway` | `5000` | Reverse proxy, IP rate limiting, optional gateway JWT verification |
| `identity-service` | `5001` | WhatsApp OTP auth, users, driver KYC, RBAC roles/employees, dashboard settings |
| `ride-service` | `5002` | Rides (cab, city-to-city, rental, parcel, freight), bidding offers, zones, support |
| `location-service` | `5003` | PostGIS driver tracking, Socket.IO, SOS alerts, chat, masked calling, FCM push |
| `payment-service` | `5004` | Wallets, ledger, EasyPaisa/JazzCash configs, subscriptions, payouts, loyalty |
| `postgres` | `5432` | PostgreSQL 16 + PostGIS (`init-db.sh` creates all 4 databases & schemas) |

## VPS Deployment (Docker Compose)

1. Create `.env` from the ready-to-use template:

   ```bash
   cp .env.example .env
   ```

   *(Optional for production later: update `POSTGRES_PASSWORD`, `JWT_SECRET`, and `ADMIN_JWT_SECRET`.)*

2. Build and start all services:

   ```bash
   docker compose up --build -d
   ```

3. Run the one-time initial seed (creates the 5 core RBAC roles + initial bootstrap accounts only if missing):

   ```bash
   docker compose exec identity-service npm run seed
   ```

   Log into the Admin Dashboard and immediately change the seeded Super Admin password.

4. Verify health:

   ```bash
   curl http://localhost:5000/health
   ```

## Local Development (Without Docker)

1. Ensure PostgreSQL (with PostGIS) is running and configure each service's `.env` (`DATABASE_URL` / `PG*`, `JWT_SECRET`, `ADMIN_JWT_SECRET`).
2. Provision databases and initial roles/accounts from `identity-service`:

   ```bash
   cd identity-service
   node scripts/setup-db.js
   npm run seed
   ```

3. Start each service (`npm start` or `npm run dev` in each service folder).

## Dashboard-Managed Runtime Settings

Application credentials and business rules are stored in PostgreSQL and configured from the Admin Dashboard (not `.env`):

- **WhatsApp OTP Settings**: Meta Cloud API token, Phone Number ID, template, and OTP expiry minutes
- **General Setting**: Firebase (FCM) service account JSON and notification keys, Google Login Client ID
- **App Setting**: Virtual Proxy Phone (masked calling), minimum deposit/withdrawal, loyalty points & conversion rate
- **Driver & Ride Setting**: Offer timeout seconds and ride search timer seconds
- **Subscription Business Model**: Ride cancellation charge rules
- **Payment Settings**: EasyPaisa, JazzCash, Cash, and Wallet gateway configuration
