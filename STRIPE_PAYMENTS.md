# Stripe payments — staged integration

Status: sandbox client only, not wired or deployed. No production database or site changes.

## Business flow
- Appointments and packages: administrator confirms slot, then generates a unique checkout URL for the full saved USD price. Payment status remains separate from appointment status.
- Gift cards: full payment before issuance; no issuance from redirect or checkbox alone for Stripe purchases. Existing records are not presumed paid.
- Initially card payments and eligible wallets only. The owner controls the US Stripe account and bank payouts.

## Next implementation gates
1. Create sandbox and separate production credentials in Supabase secrets; no keys in GitHub/browser. Configure site origin and separate webhook signing secrets.
2. Introduce a service-role-only payment ledger with order FK, integer cents, USD, unique attempt/session/payment-intent identifiers, environment, and lifecycle; lock order when claiming attempts. Keep webhook event deduplication and settlement atomic. Prevent duplicate active sessions, duplicate payments and cancellation races. Define expiration/retry/refund policies before go-live.
3. Add authenticated admin checkout creation for confirmed appointments; gift checkout creation from validated existing server-side catalog/order. Use the committed sandbox helper only after storing a stable attempt ID and checking status. Never accept amount from browser.
4. Implement dedicated Stripe webhook using official signature verification on raw bytes; retrieve session, verify environment, order/attempt, amount, currency and paid state. Return retryable errors on persistence failure; duplicate events are harmless. Never authorize gift issuance from a success redirect. Reconcile refunds and disputes; handle paid-after-cancel as review.
5. Add bilingual result page, admin payment status and share link, gift checkout UI. Verify no public customer details leak. Preserve booking overlap protection.
6. Test successful/declined/expired sessions, forged webhook, replay, parallel requests, double payment, cancellations, refunds and existing records. Separate sandbox from live data. Publish only after tests pass and the owner approves activation.
7. Owner: register or access https://dashboard.stripe.com/ ; complete business activation and bank details herself, invite developer with minimum necessary role. Do not share passwords or API secrets via chat.

References: https://docs.stripe.com/api/checkout/sessions/create ; https://docs.stripe.com/checkout/fulfillment ; https://docs.stripe.com/webhooks .
