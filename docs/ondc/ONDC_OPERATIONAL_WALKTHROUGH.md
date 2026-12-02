# ONDC Operational Walkthrough — Cottkart Seller NP

**Duration**: ~30 minutes
**Domain**: ONDC:RET10 (Grocery)
**Role**: Seller Network Participant (MSN)
**Platform**: Cottkart ONDC Connector

---

## Pre-Demo Setup

1. Login to dashboard at `https://ondc.cottkart.com/`
2. Navigate to **Settlements** page
3. Click **"Seed Demo"** to populate demo data
4. Verify 9 demo settlements appear with DEMO badges
5. Confirm the yellow banner: "DEMO MODE — Simulated transactions"

---

## Walkthrough Sequence

### 1. Platform Introduction (2 min)

- Show the **Dashboard** page
- Point out: Vendors, Products, Orders, Settlements, IGM sections
- Explain: "Cottkart operates as a Multi-Seller Network (MSN) connecting sellers to ONDC"

### 2. IGM 2.0 Dashboard (3 min)

- Navigate to **IGM** page
- Show summary cards: Open, In Progress, Resolved, Closed
- **Screen**: List of grievances with status badges
- Explain: "Our IGM 2.0 implementation handles the full lifecycle — OPEN through CLOSED"

### 3. IGM Complaint Workflow (3 min)

- Click on any complaint to open the detail panel
- Show: Issue ID, category, order link, timeline
- Show the protocol event timeline (issue → on_issue → resolution)
- **Key point**: "Each state transition follows the ONDC IGM 2.0 spec with proper callbacks"

### 4. Settlement Calculations (3 min)

- Navigate to **Settlements** page
- Show the **7 summary cards**: Total Obligations, Pending, Processing, Completed, Failed, This Month, Recon Mismatches
- Click on **DEMO-ORD-001** to open the detail drawer
- **Show financial breakdown**:
  - Order Amount: ₹598.00
  - Commission (Finder Fee + Platform): -₹29.90
  - Net Seller Payable: ₹568.10
- Explain: "Commission includes buyer app finder fee (3%) plus our platform commission (2%)"

### 5. Pending Settlement (2 min)

- In the detail drawer for DEMO-ORD-001
- Point out: Status = Pending, no UTR/payout reference
- Explain: "This order is delivered but payout hasn't been processed yet"

### 6. Simulate Payout Processing (3 min)

- Click **"Simulate Payout"** button on DEMO-ORD-001
- Confirm the dialog: "This will simulate a payout for this DEMO settlement"
- Show the status change: Pending → Processing → Completed
- Show the DEMO-UTR reference appears
- **Key point**: "In production, this triggers Cashfree bank transfer. The kill switch (LIVE_PAYOUTS_ENABLED) prevents accidental live payouts"

### 7. Completed Settlement (2 min)

- Click on **DEMO-ORD-004** (already completed)
- Show: Status = Completed, UTR = DEMO-UTR-00001
- Show the audit history at the bottom: settlement_created → simulated_payout_completed
- Explain: "Every state change is logged in the immutable audit trail"

### 8. Reconciliation — Matched (3 min)

- Switch to **Reconciliation** tab
- Show DEMO-ORD-001: Expected ₹568.10, Received ₹568.10, Difference ₹0.00, Status: Matched
- Explain: "Automated reconciliation compares expected settlement amounts against received amounts"

### 9. Reconciliation — Underpayment (3 min)

- Find **DEMO-ORD-002**: Expected ₹1,187.50, Received ₹1,100.00, Difference -₹87.50, Status: Underpaid
- Click **"Investigate"** button
- Select "Mark for Investigation" and add notes: "Verifying with BAP — possible deduction not reflected"
- Submit → show investigation_status changes to "investigating"
- Then resolve: Select "Mark Resolved", notes: "BAP confirmed logistics deduction of ₹87.50"
- **Key point**: "Financial amounts are never auto-adjusted. Discrepancies require explicit investigation and resolution"

### 10. Discrepancy Resolution (2 min)

- Show the resolved discrepancy in the reconciliation table
- Click on the settlement in Order-wise tab to show the audit trail
- Point out: Every investigation action (investigate, resolve, reopen) is logged with timestamp and operator

### 11. Refund Adjustment (2 min)

- Find **DEMO-ORD-009** in reconciliation: Status = Refund Adjusted
- Expected ₹332.50, Received ₹282.50, Difference -₹50.00
- Show the investigation notes: "Refund of ₹50 applied for IGM complaint DEMO-IGM-001"
- Explain: "When an IGM complaint results in a refund, the settlement reconciliation is updated to reflect the adjusted amount"

### 12. Audit Trail (2 min)

- Switch to **Audit Trail** tab
- Show chronological event log
- Point out: event type, previous/new status, operator, timestamp, DEMO indicator
- Explain: "Complete immutable audit trail for compliance and dispute resolution"

---

## Expected Reviewer Questions & Answers

### Q: How do you handle actual payouts?
**A**: We integrate with Cashfree for bank transfers. A kill switch (LIVE_PAYOUTS_ENABLED) prevents accidental live payouts. Each payout attempt is logged in the audit trail.

### Q: How is the settlement amount calculated?
**A**: Order Amount - Buyer App Finder Fee (from ONDC payment tags) - Platform Commission (configurable %). We use decimal arithmetic to avoid floating-point errors.

### Q: What happens when there's a reconciliation mismatch?
**A**: Discrepancies are flagged automatically. An operator must investigate, add notes, and explicitly resolve. Financial amounts are never auto-adjusted.

### Q: How does IGM connect to settlements?
**A**: When an IGM complaint results in a refund, the expected settlement is recalculated. The reconciliation entry is updated to "refund_adjusted" with the difference noted.

### Q: Are you RSF (Reconciliation & Settlement Framework) compliant?
**A**: Our settlement calculation and reconciliation tracking are operational. Full RSF compliance (ONDC RSF APIs) is pending ONDC RSF spec finalization. Currently, settlements are calculated locally and payouts are via direct bank transfer.

### Q: How do you ensure audit integrity?
**A**: The settlement_audit_log table is append-only. Each event records the operator, timestamp, previous state, and new state. Demo events are clearly flagged with is_demo=1.

---

## Remaining Integration Gaps

| Item | Status | Notes |
|------|--------|-------|
| RSF API integration | Pending | Awaiting ONDC RSF spec finalization |
| On-network logistics settlement | Pending | Requires LSP integration (Flow A1) |
| Multi-vendor split settlement | Partial | Single vendor per order works; multi-vendor order splitting TBD |
| Automated reconciliation from BAP | Manual | Currently operator-driven; BAP settlement reports not yet integrated |
| Production Cashfree integration | Ready | Code exists; requires LIVE_PAYOUTS_ENABLED=true + Cashfree credentials |

---

## Post-Demo Cleanup

1. Click **"Clean Demo"** to remove all DEMO- prefixed records
2. Verify settlements, reconciliation, and audit tables are clean
