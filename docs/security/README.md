# Read Only Abuse Investigation

Purpose: check whether the unprotected admin endpoints were abused before the fix.

Rules
1. Do not run against production.
2. Run only on a read only copy provided by the owner, or after the owner explicitly authorises a controlled investigation.
3. The script wraps everything in BEGIN READ ONLY and ends with ROLLBACK. It never modifies balances or transactions.

How to run (on a copy)
1. Create a role with SELECT only: `CREATE ROLE auditor LOGIN PASSWORD '...'; GRANT SELECT ON ALL TABLES IN SCHEMA public TO auditor;`
2. `psql "$READONLY_COPY_URL" -f docs/security/abuse_investigation_readonly.sql > results.txt`
3. Treat results as sensitive (they contain emails and balances). Store them privately.

Reading the results
Q2 to Q4 and Q6 suggest minted or unverified coins. Q5 should be reconciled with Paystack transfer records. Q7 depends on whether activity logging recorded routes. Findings are leads, not proof. Any correction of balances needs the owner's separate decision.
