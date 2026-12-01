#!/bin/sh
set -e

echo "=========================================================="
echo "    SASTISAWARI - INITIALIZING MICROSERVICE DATABASES      "
echo "=========================================================="

# Create all 4 microservice databases
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    CREATE DATABASE sastisawari_identity_db;
    CREATE DATABASE sastisawari_ride_db;
    CREATE DATABASE sastisawari_location_comm_db;
    CREATE DATABASE sastisawari_payment_db;
    GRANT ALL PRIVILEGES ON DATABASE sastisawari_identity_db TO $POSTGRES_USER;
    GRANT ALL PRIVILEGES ON DATABASE sastisawari_ride_db TO $POSTGRES_USER;
    GRANT ALL PRIVILEGES ON DATABASE sastisawari_location_comm_db TO $POSTGRES_USER;
    GRANT ALL PRIVILEGES ON DATABASE sastisawari_payment_db TO $POSTGRES_USER;
EOSQL

echo "[1/4] Applying Identity Service Schema..."
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "sastisawari_identity_db" -f /schemas/identity-schema.sql

echo "[2/4] Applying Ride Service Schema..."
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "sastisawari_ride_db" -f /schemas/ride-schema.sql

echo "[3/4] Enabling PostGIS & Applying Location Service Schema..."
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "sastisawari_location_comm_db" <<-EOSQL
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
    CREATE EXTENSION IF NOT EXISTS "postgis";
EOSQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "sastisawari_location_comm_db" -f /schemas/location-schema.sql

echo "[4/4] Applying Payment Service Schema..."
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "sastisawari_payment_db" -f /schemas/payment-schema.sql

echo "=========================================================="
echo "    ALL DATABASES & SCHEMAS INITIALIZED SUCCESSFULLY!      "
echo "=========================================================="
echo "=========================================================="
echo "    ALL DATABASES & SCHEMAS INITIALIZED SUCCESSFULLY!      "
echo "=========================================================="
