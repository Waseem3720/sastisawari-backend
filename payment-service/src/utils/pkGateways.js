const crypto = require("crypto");

function formatJazzCashTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function getGatewayBaseUrl(gateway, isSandbox) {
    if (gateway === "jazzcash") {
        const override = String(process.env.JAZZCASH_API_BASE_URL || "").trim().replace(/\/+$/, "");
        if (override) return override;
        return isSandbox ? "https://sandbox.jazzcash.com.pk" : "https://payments.jazzcash.com.pk";
    }
    const override = String(process.env.EASYPAISA_API_BASE_URL || "").trim().replace(/\/+$/, "");
    if (override) return override;
    return isSandbox ? "https://easypaystg.easypaisa.com.pk" : "https://easypay.easypaisa.com.pk";
}

function computeJazzCashSecureHash(fields, integritySalt) {
    const sortedKeys = Object.keys(fields)
        .filter((k) => k !== "pp_SecureHash" && fields[k] !== undefined && fields[k] !== null && String(fields[k]) !== "")
        .sort();
    const raw = `${String(integritySalt)}&${sortedKeys.map((k) => String(fields[k])).join("&")}`;
    return crypto.createHmac("sha256", String(integritySalt)).update(raw).digest("hex").toUpperCase();
}

function verifyTimingSafeHex(expectedHex, providedHex) {
    const a = Buffer.from(String(expectedHex || "").trim().toLowerCase(), "utf8");
    const b = Buffer.from(String(providedHex || "").trim().toLowerCase(), "utf8");
    if (!a.length || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function verifyCallbackSignature(gateway, payload, gatewayConfig) {
    const salt = String(gatewayConfig?.integrity_salt || "").trim();
    if (!salt) return false;

    if (gateway === "jazzcash") {
        const provided = payload.pp_SecureHash || payload.gateway_signature;
        if (!provided) return false;
        const expected = computeJazzCashSecureHash(payload, salt);
        return verifyTimingSafeHex(expected, provided);
    }

    const provided = payload.checksum || payload.signature || payload.gateway_signature;
    if (!provided) return false;
    const txnRef = String(payload.orderId || payload.gateway_txn_ref || "");
    const amount = String(payload.transactionAmount || payload.amount || "");
    const status = String(payload.transactionStatus || payload.status || "");
    const expected = crypto.createHmac("sha256", salt).update(`${txnRef}:${amount}:${status}`).digest("hex");
    return verifyTimingSafeHex(expected, provided);
}

async function initiateTopupRequest({ gateway, gatewayConfig, amount, txnRef, userId, mobileNumber, callbackUrl }) {
    const isSandbox = Boolean(gatewayConfig.is_sandbox);
    const baseUrl = getGatewayBaseUrl(gateway, isSandbox);
    const storeId = String(gatewayConfig.store_id || "").trim();
    const password = String(gatewayConfig.password_hash || "").trim();
    const salt = String(gatewayConfig.integrity_salt || "").trim();

    if (gateway === "jazzcash") {
        const now = new Date();
        const expiry = new Date(now.getTime() + 60 * 60 * 1000);
        const payload = {
            pp_Version: "1.1",
            pp_TxnType: mobileNumber ? "MWALLET" : "MPAY",
            pp_Language: "EN",
            pp_MerchantID: storeId,
            pp_Password: password,
            pp_TxnRefNo: txnRef,
            pp_Amount: String(Math.round(amount * 100)),
            pp_TxnCurrency: "PKR",
            pp_TxnDateTime: formatJazzCashTimestamp(now),
            pp_TxnExpiryDateTime: formatJazzCashTimestamp(expiry),
            pp_BillReference: `WALLET-${String(userId).slice(0, 8)}`,
            pp_Description: `SastiSawari Wallet Topup PKR ${amount}`,
            pp_ReturnURL: callbackUrl,
            ...(mobileNumber && { pp_MobileNumber: String(mobileNumber).trim() })
        };
        if (salt) {
            payload.pp_SecureHash = computeJazzCashSecureHash(payload, salt);
        }

        const shouldCallHttp = !isSandbox || Boolean(process.env.JAZZCASH_API_BASE_URL);
        if (shouldCallHttp) {
            const endpoint = `${baseUrl}/ApplicationAPI/API/2.0/Purchase/DoMobileAccountTransaction`;
            const res = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(10000)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                const err = new Error(`JazzCash initiation failed (${res.status}): ${data?.pp_ResponseMessage || res.statusText}`);
                err.statusCode = 502;
                throw err;
            }
            return {
                mode: isSandbox ? "sandbox" : "live",
                endpoint,
                txn_ref: txnRef,
                checkout_payload: payload,
                provider_response: data,
                settled: data?.pp_ResponseCode === "000"
            };
        }

        return {
            mode: "sandbox",
            endpoint: `${baseUrl}/CustomerPortal/transactionmanagement/merchantform`,
            txn_ref: txnRef,
            checkout_payload: payload,
            provider_response: null,
            settled: false
        };
    }

    // EasyPaisa MA / Checkout initiation
    const username = String(gatewayConfig.username || "").trim();
    const credsHeader = Buffer.from(`${username}:${password}`).toString("base64");
    const epPayload = {
        orderId: txnRef,
        storeId,
        transactionAmount: amount.toFixed(2),
        transactionType: "MA",
        ...(mobileNumber && { mobileAccountNo: String(mobileNumber).trim() }),
        ...(gatewayConfig.account_number && { accountNum: gatewayConfig.account_number })
    };
    if (salt) {
        epPayload.signature = crypto.createHmac("sha256", salt).update(`${storeId}:${txnRef}:${amount.toFixed(2)}`).digest("hex");
    }

    const shouldCallHttp = !isSandbox || Boolean(process.env.EASYPAISA_API_BASE_URL);
    if (shouldCallHttp) {
        const endpoint = `${baseUrl}/easypay-service/rest/v4/initiate-ma-transaction`;
        const res = await fetch(endpoint, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Credentials": credsHeader
            },
            body: JSON.stringify(epPayload),
            signal: AbortSignal.timeout(10000)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            const err = new Error(`EasyPaisa initiation failed (${res.status}): ${data?.responseDesc || res.statusText}`);
            err.statusCode = 502;
            throw err;
        }
        return {
            mode: isSandbox ? "sandbox" : "live",
            endpoint,
            txn_ref: txnRef,
            checkout_payload: epPayload,
            provider_response: data,
            settled: data?.responseCode === "0000"
        };
    }

    return {
        mode: "sandbox",
        endpoint: `${baseUrl}/easypay/Index.jsf`,
        txn_ref: txnRef,
        checkout_payload: epPayload,
        provider_response: null,
        settled: false
    };
}

async function inquireTopupTransaction({ gateway, gatewayConfig, txnRef }) {
    const isSandbox = Boolean(gatewayConfig.is_sandbox);
    const baseUrl = getGatewayBaseUrl(gateway, isSandbox);
    const storeId = String(gatewayConfig.store_id || "").trim();
    const password = String(gatewayConfig.password_hash || "").trim();
    const salt = String(gatewayConfig.integrity_salt || "").trim();

    if (gateway === "jazzcash") {
        const payload = {
            pp_TxnRefNo: txnRef,
            pp_MerchantID: storeId,
            pp_Password: password
        };
        if (salt) payload.pp_SecureHash = computeJazzCashSecureHash(payload, salt);

        const res = await fetch(`${baseUrl}/ApplicationAPI/API/PaymentInquiry/Inquire`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            const err = new Error(`JazzCash inquiry failed (${res.status}): ${data?.pp_ResponseMessage || res.statusText}`);
            err.statusCode = 502;
            throw err;
        }
        const code = String(data?.pp_ResponseCode || "");
        const paymentStatus = String(data?.pp_PaymentResponseCode || code);
        return {
            settled: code === "000" && paymentStatus === "000",
            failed: Boolean(code) && code !== "000" && paymentStatus !== "157",
            response_code: code,
            provider_txn_id: data?.pp_RetreivalReferenceNo || txnRef,
            raw: data
        };
    }

    const username = String(gatewayConfig.username || "").trim();
    const credsHeader = Buffer.from(`${username}:${password}`).toString("base64");
    const res = await fetch(`${baseUrl}/easypay-service/rest/v4/inquire-transaction`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Credentials": credsHeader
        },
        body: JSON.stringify({
            orderId: txnRef,
            storeId,
            accountNum: gatewayConfig.account_number || ""
        }),
        signal: AbortSignal.timeout(10000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(`EasyPaisa inquiry failed (${res.status}): ${data?.responseDesc || res.statusText}`);
        err.statusCode = 502;
        throw err;
    }
    const status = String(data?.transactionStatus || "").toUpperCase();
    return {
        settled: data?.responseCode === "0000" && (status === "PAID" || status === "COMPLETED" || status === ""),
        failed: status === "FAILED" || status === "CANCELLED" || status === "EXPIRED",
        response_code: data?.responseCode || "",
        provider_txn_id: data?.transactionId || txnRef,
        raw: data
    };
}

async function initiatePayoutTransfer({ payout, gatewayConfig }) {
    const provider = payout.payout_method;
    const configuredUrl = String(gatewayConfig?.disbursement_url || process.env.PAYOUT_PROVIDER_URL || "").trim().replace(/\/+$/, "");

    if (provider === "bank_transfer" || !gatewayConfig || !gatewayConfig.is_active) {
        return {
            reconciliation_status: "initiated",
            provider_transfer_ref: `PAY-${payout.id.slice(0, 8).toUpperCase()}`,
            raw: { mode: "manual_bank_queue", method: provider }
        };
    }

    const isSandbox = Boolean(gatewayConfig.is_sandbox);
    const shouldCallHttp = Boolean(configuredUrl) || (!isSandbox && String(gatewayConfig.store_id || "").trim());
    if (!shouldCallHttp) {
        return {
            reconciliation_status: "initiated",
            provider_transfer_ref: `SBX-${provider.toUpperCase()}-${payout.id.slice(0, 8).toUpperCase()}`,
            raw: { mode: "sandbox", method: provider }
        };
    }

    const baseUrl = configuredUrl || getGatewayBaseUrl(provider, isSandbox);
    const endpoint = `${baseUrl}/${provider}/disburse`;
    const salt = String(gatewayConfig.integrity_salt || "").trim();
    const body = {
        payout_id: payout.id,
        amount: Number(payout.amount).toFixed(2),
        account_title: payout.account_title,
        account_number_iban: payout.account_number_iban,
        bank_name: payout.bank_name || null,
        store_id: gatewayConfig.store_id
    };
    if (salt) {
        body.signature = crypto.createHmac("sha256", salt).update(`${payout.id}:${body.amount}:${payout.account_number_iban}`).digest("hex");
    }

    const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(`Payout provider disbursement failed (${res.status}): ${data?.message || res.statusText}`);
        err.statusCode = 502;
        throw err;
    }

    return {
        reconciliation_status: data?.settled ? "settled" : "initiated",
        provider_transfer_ref: data?.transfer_ref || `TX-${payout.id.slice(0, 8)}`,
        raw: data
    };
}

module.exports = {
    computeJazzCashSecureHash,
    verifyCallbackSignature,
    initiateTopupRequest,
    inquireTopupTransaction,
    initiatePayoutTransfer
};
