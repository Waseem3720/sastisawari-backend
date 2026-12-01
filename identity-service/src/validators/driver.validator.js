// Pakistani CNIC validation (13 digits: 12345-1234567-1 or 1234512345671)
function formatCNIC(cnic) {
    if (!cnic) return null;
    const clean = cnic.replace(/[^0-9]/g, "");
    if (clean.length !== 13) return null;
    return `${clean.slice(0, 5)}-${clean.slice(5, 12)}-${clean.slice(12)}`;
}

module.exports = {
    formatCNIC
};
