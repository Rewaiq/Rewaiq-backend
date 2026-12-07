/* READ ONLY ABUSE INVESTIGATION. DO NOT RUN AGAINST PRODUCTION.
   Run only against a read only copy supplied by the owner, or after the owner explicitly authorises a controlled investigation.
   Every statement is a SELECT inside a READ ONLY transaction. No balances or transactions are modified.
   Column names come from the application code and may need adjusting after the real schema is confirmed. */
BEGIN READ ONLY;

/* Q1. Who has the admin role right now (confirm the list is expected). */
SELECT id, full_name, email, role, created_at FROM users WHERE role = 'admin' ORDER BY id;

/* Q2. Completions approved by someone: approved task completions per user, largest first (self approval would show as unusually high ratios). */
SELECT tc.user_id, COUNT(*) AS approved_completions, SUM(t.reward_coins) AS coins_from_approvals
FROM task_completions tc JOIN tasks t ON t.id = tc.task_id
WHERE tc.status IN ('approved', 'completed')
GROUP BY tc.user_id ORDER BY coins_from_approvals DESC LIMIT 50;

/* Q3. Task reward transactions that have no matching approved completion for the same user (possible minted coins). */
SELECT tx.id, tx.user_id, tx.amount, tx.created_at, tx.metadata
FROM transactions tx
WHERE tx.type = 'task_reward'
  AND NOT EXISTS (SELECT 1 FROM task_completions tc WHERE tc.user_id = tx.user_id AND tc.status IN ('approved', 'completed'))
ORDER BY tx.created_at DESC LIMIT 200;

/* Q4. Users whose balance differs from the sum of their ledger (credits minus completed cashouts). Heuristic only: opening balances or other credit types may explain differences. */
SELECT u.id, u.email, u.coin_balance,
       COALESCE(SUM(CASE WHEN tx.type <> 'cashout' THEN tx.amount ELSE 0 END), 0) AS credits,
       COALESCE(SUM(CASE WHEN tx.type = 'cashout' AND tx.status = 'completed' THEN tx.amount ELSE 0 END), 0) AS paid_out
FROM users u LEFT JOIN transactions tx ON tx.user_id = u.id
GROUP BY u.id HAVING u.coin_balance <> COALESCE(SUM(CASE WHEN tx.type <> 'cashout' THEN tx.amount ELSE 0 END), 0)
  - COALESCE(SUM(CASE WHEN tx.type = 'cashout' AND tx.status = 'completed' THEN tx.amount ELSE 0 END), 0)
ORDER BY u.coin_balance DESC LIMIT 100;

/* Q5. Cashouts marked completed: list with user and timing, to compare against Paystack records. */
SELECT tx.id, tx.user_id, tx.amount, tx.status, tx.created_at, tx.metadata FROM transactions tx WHERE tx.type = 'cashout' ORDER BY tx.created_at DESC LIMIT 200;

/* Q6. Cashouts that are completed but carry no Paystack transfer reference in metadata (possible manual approval by a non admin). */
SELECT tx.id, tx.user_id, tx.amount, tx.created_at FROM transactions tx
WHERE tx.type = 'cashout' AND tx.status = 'completed' AND (tx.metadata IS NULL OR tx.metadata::text NOT ILIKE '%transfer%') ORDER BY tx.created_at DESC;

/* Q7. Activity log entries hitting admin style routes by users who are not admins (only if the application logged routes in details). */
SELECT al.id, al.user_id, al.action, al.details, al.ip_address, al.created_at
FROM activity_logs al LEFT JOIN users u ON u.id = al.user_id
WHERE (al.details::text ILIKE '%/api/admin%' OR al.details::text ILIKE '%campaigns/approve%' OR al.details::text ILIKE '%tasks/%approve%')
  AND COALESCE(u.role, 'none') <> 'admin' ORDER BY al.created_at DESC LIMIT 200;

/* Q8. Users with the highest balances and how recently they were created (large balances on young accounts deserve review). */
SELECT id, email, coin_balance, created_at FROM users ORDER BY coin_balance DESC LIMIT 25;

/* Q9. Campaign requests approved, with the resulting tasks, to spot approvals that were not made by staff. */
SELECT cr.id, cr.brand_name, cr.status, cr.approved_at, cr.paystack_reference FROM campaign_requests cr WHERE cr.status = 'approved' ORDER BY cr.approved_at DESC;

/* Q10. Blocked IP table size and recent removals are not logged by the app; compare the current list with any external firewall logs. */
SELECT id, ip_address, blocked_at, expires_at FROM blocked_ips ORDER BY blocked_at DESC LIMIT 100;

ROLLBACK;
