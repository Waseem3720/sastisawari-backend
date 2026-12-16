/**
 * SastiSawari Identity Service Initial Seeder.
 * Run manually once after DB setup: npm run seed  (or: node seed/seed.js)
 *
 * Seeds initial bootstrap data only when missing (never overwrites existing data):
 *  1. Main RBAC roles & 28-module permissions
 *  2. Initial Admin account (users + admin_employees)
 *  3. Initial Driver account (users + driver_profiles)
 *  4. Initial Passenger account (users)
 *
 * Initial credentials are for first-time bootstrap and should be updated from the Dashboard/app.
 */
const path = require("path");
const bcrypt = require("bcryptjs");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const db = require("../src/config/db");

const ROLE_MODULES = [
    "Dashboard",
    "Customer",
    "Driver",
    "Approval Pending Driver",
    "Online Drivers",
    "Roles",
    "Employees",
    "SOS Alerts",
    "Services",
    "Cab Booking History",
    "Inter City Ride History",
    "Parcel Ride History",
    "Freight Ride History",
    "Rental Ride History",
    "Rental Packages",
    "Zone",
    "Onboarding Screens",
    "Push Notification",
    "Vehicle Types",
    "Vehicle Brands",
    "Subscription Plans",
    "Help and Support",
    "Payout Requests",
    "Banners",
    "Offers",
    "Documents",
    "Email Templates",
    "Settings",
    "Dispatcher Panel"
];

const FULL = { view: true, create: true, update: true, delete: true };
const READ = { view: true, create: false, update: false, delete: false };
const MANAGE = { view: true, create: true, update: true, delete: false };
const NONE = { view: false, create: false, update: false, delete: false };

const ROLES = [
    {
        name: "Super Admin",
        description: "Full access to all 28 platform modules",
        is_protected: true,
        has_full_access: true,
        permissions: () => FULL
    },
    {
        name: "Operations Manager",
        description: "Manages drivers, customers, bookings, fleet catalog, zones, and dispatch operations",
        is_protected: true,
        has_full_access: false,
        permissions: (mod) => {
            if (["Roles", "Employees", "Settings"].includes(mod)) return READ;
            if (mod === "Payout Requests") return { view: true, create: false, update: true, delete: false };
            return MANAGE;
        }
    },
    {
        name: "Dispatcher",
        description: "Monitors live drivers, active rides, dispatch panel, and SOS alerts",
        is_protected: true,
        has_full_access: false,
        permissions: (mod) => {
            if (["Dispatcher Panel", "SOS Alerts"].includes(mod)) return MANAGE;
            if ([
                "Dashboard",
                "Customer",
                "Driver",
                "Online Drivers",
                "Cab Booking History",
                "Inter City Ride History",
                "Parcel Ride History",
                "Rental Ride History",
                "Zone"
            ].includes(mod)) return READ;
            return NONE;
        }
    },
    {
        name: "Support Specialist",
        description: "Handles customer and driver support tickets, SOS alerts, and ride inquiries",
        is_protected: true,
        has_full_access: false,
        permissions: (mod) => {
            if (["Help and Support", "SOS Alerts"].includes(mod)) return MANAGE;
            if ([
                "Dashboard",
                "Customer",
                "Driver",
                "Approval Pending Driver",
                "Cab Booking History",
                "Inter City Ride History",
                "Parcel Ride History",
                "Rental Ride History",
                "Documents"
            ].includes(mod)) return READ;
            return NONE;
        }
    },
    {
        name: "Accountant",
        description: "Oversees payout requests, subscription plans, offers, and ride financial records",
        is_protected: true,
        has_full_access: false,
        permissions: (mod) => {
            if (mod === "Payout Requests") return { view: true, create: false, update: true, delete: false };
            if ([
                "Dashboard",
                "Customer",
                "Driver",
                "Subscription Plans",
                "Offers",
                "Cab Booking History",
                "Inter City Ride History",
                "Parcel Ride History",
                "Rental Ride History",
                "Rental Packages"
            ].includes(mod)) return READ;
            return NONE;
        }
    }
];

// Initial bootstrap accounts (only inserted if they do not already exist)
const INITIAL_ADMIN = {
    full_name: "Chief Operations Director",
    email: "superadmin@sastisawari.pk",
    phone_number: "+923000000001",
    password: "AdminSecurePassword123!",
    referral_code: "ADM000001",
    role_name: "Super Admin"
};

const INITIAL_DRIVER = {
    full_name: "Default Captain",
    email: "driver@sastisawari.pk",
    phone_number: "+923000000002",
    referral_code: "DRV000001",
    cnic_number: "35202-0000000-1",
    license_number: "LHR-DRV-000001"
};

const INITIAL_PASSENGER = {
    full_name: "Default Passenger",
    email: "passenger@sastisawari.pk",
    phone_number: "+923000000003",
    referral_code: "PAS000001"
};

async function seedRoles(client) {
    const existingRes = await client.query(
        "SELECT name FROM roles WHERE name = ANY($1)",
        [ROLES.map((r) => r.name)]
    );
    const existingNames = new Set(existingRes.rows.map((r) => r.name));

    if (existingNames.size === ROLES.length) {
        console.log("Main roles already exist — skipping role seed.");
        return;
    }

    for (const roleDef of ROLES) {
        let roleRow = await client.query("SELECT id FROM roles WHERE name = $1 LIMIT 1", [roleDef.name]);
        if (!roleRow.rows[0]) {
            roleRow = await client.query(
                `INSERT INTO roles (name, description, is_protected, has_full_access)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id`,
                [roleDef.name, roleDef.description, roleDef.is_protected, roleDef.has_full_access]
            );
            const roleId = roleRow.rows[0].id;

            for (const moduleName of ROLE_MODULES) {
                const perms = roleDef.permissions(moduleName);
                await client.query(
                    `INSERT INTO role_permissions (role_id, module_name, can_view, can_create, can_update, can_delete)
                     VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (role_id, module_name) DO NOTHING`,
                    [
                        roleId,
                        moduleName,
                        Boolean(perms.view),
                        Boolean(perms.create),
                        Boolean(perms.update),
                        Boolean(perms.delete)
                    ]
                );
            }
            console.log(`Seeded role: ${roleDef.name}`);
        }
    }
}

async function seedAdminAccount(client) {
    const existingAdmin = await client.query("SELECT id FROM admin_employees LIMIT 1");
    if (existingAdmin.rows[0]) {
        console.log("Admin employee already exists — skipping initial admin seed.");
        return;
    }

    const roleRes = await client.query("SELECT id FROM roles WHERE name = $1 LIMIT 1", [INITIAL_ADMIN.role_name]);
    if (!roleRes.rows[0]) {
        throw new Error(`Required role '${INITIAL_ADMIN.role_name}' was not found`);
    }

    let userRes = await client.query(
        "SELECT id FROM users WHERE email = $1 OR phone_number = $2 LIMIT 1",
        [INITIAL_ADMIN.email, INITIAL_ADMIN.phone_number]
    );
    if (!userRes.rows[0]) {
        userRes = await client.query(
            `INSERT INTO users (
                phone_number, email, full_name, primary_role, status,
                is_phone_verified, is_driver_verified, referral_code
             ) VALUES ($1, $2, $3, 'admin', 'active', TRUE, FALSE, $4)
             RETURNING id`,
            [INITIAL_ADMIN.phone_number, INITIAL_ADMIN.email, INITIAL_ADMIN.full_name, INITIAL_ADMIN.referral_code]
        );
    }

    const passwordHash = await bcrypt.hash(INITIAL_ADMIN.password, 10);
    await client.query(
        `INSERT INTO admin_employees (user_id, role_id, password_hash, is_active)
         VALUES ($1, $2, $3, TRUE)
         ON CONFLICT (user_id) DO NOTHING`,
        [userRes.rows[0].id, roleRes.rows[0].id, passwordHash]
    );
    console.log(`Seeded initial admin (${INITIAL_ADMIN.email})`);
}

async function seedDriverAccount(client) {
    const existingDriver = await client.query("SELECT id FROM driver_profiles LIMIT 1");
    if (existingDriver.rows[0]) {
        console.log("Driver account already exists — skipping initial driver seed.");
        return;
    }

    let userRes = await client.query(
        "SELECT id FROM users WHERE phone_number = $1 OR email = $2 LIMIT 1",
        [INITIAL_DRIVER.phone_number, INITIAL_DRIVER.email]
    );
    if (!userRes.rows[0]) {
        userRes = await client.query(
            `INSERT INTO users (
                phone_number, email, full_name, primary_role, status,
                is_phone_verified, is_driver_verified, referral_code
             ) VALUES ($1, $2, $3, 'driver', 'active', TRUE, TRUE, $4)
             RETURNING id`,
            [INITIAL_DRIVER.phone_number, INITIAL_DRIVER.email, INITIAL_DRIVER.full_name, INITIAL_DRIVER.referral_code]
        );
    }

    await client.query(
        `INSERT INTO driver_profiles (
            user_id, cnic_number, license_number, approval_status, is_online
         ) VALUES ($1, $2, $3, 'approved', FALSE)
         ON CONFLICT (user_id) DO NOTHING`,
        [userRes.rows[0].id, INITIAL_DRIVER.cnic_number, INITIAL_DRIVER.license_number]
    );
    console.log(`Seeded initial driver (${INITIAL_DRIVER.phone_number})`);
}

async function seedPassengerAccount(client) {
    const existingPassenger = await client.query(
        "SELECT id FROM users WHERE primary_role = 'passenger' LIMIT 1"
    );
    if (existingPassenger.rows[0]) {
        console.log("Passenger account already exists — skipping initial passenger seed.");
        return;
    }

    await client.query(
        `INSERT INTO users (
            phone_number, email, full_name, primary_role, status,
            is_phone_verified, is_driver_verified, referral_code
         ) VALUES ($1, $2, $3, 'passenger', 'active', TRUE, FALSE, $4)
         ON CONFLICT (phone_number) DO NOTHING`,
        [INITIAL_PASSENGER.phone_number, INITIAL_PASSENGER.email, INITIAL_PASSENGER.full_name, INITIAL_PASSENGER.referral_code]
    );
    console.log(`Seeded initial passenger (${INITIAL_PASSENGER.phone_number})`);
}

async function runSeed() {
    const client = await db.pool.connect();
    try {
        await client.query("BEGIN");
        await seedRoles(client);
        await seedAdminAccount(client);
        await seedDriverAccount(client);
        await seedPassengerAccount(client);
        await client.query("COMMIT");
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

(async () => {
    try {
        await runSeed();
        console.log("DONE: Initial seed check complete.");
    } catch (err) {
        console.error("SEED FAILED:", err.message);
        process.exitCode = 1;
    } finally {
        await db.pool.end();
    }
})();
