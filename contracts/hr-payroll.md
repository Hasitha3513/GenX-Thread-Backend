# HR and payroll

Run migration 12 before starting the API. Rolling back removes the HR tables. The append-only accounting journal retains its postings.

The signed-in session determines company, branch and business date. POST commands require an Idempotency-Key. Reuse the same key and body for a retry. Updates use the returned ID and version. [Request schemas](../src/hr-schema.ts) define accepted fields and values.

## Staff

HR manages recruitment, effective employment terms, staff files, rosters, timesheets and leave. Link an Employee login at registration for self-service. An optional Agent link prevents a separate delivery payout and shift commission in the same month. Store only the last four digits of the bank account. Offboarding checks unresolved obligations and revokes linked branch access.

Employees can GET `/api/v1/me/employment`, `/api/v1/me/leave`, `/api/v1/me/payslips` and `/api/v1/me/payslips/{id}`. Use `applyLeave` for personal requests. Another authorized person decides. Approval creates daily leave entries. Cancellation releases the dates.

## Salary processing

1. Managers configure monthly policy. Project defaults use manual proration, employee EPF 8%, employer EPF 12% and ETF 3%. Enter APIT as an explicit pay item. Amounts use whole LKR with half-up contribution rounding. Accounts records advances with an installment and start month.
2. GET `/api/v1/branches/{branch}/payroll/eligibility?period=YYYY-MM`. Accounts posts period, unique employees, confirm set to true and note to `/api/v1/branches/{branch}/payroll/runs`. This freezes each employee's calculation inputs. Pending and approved runs block closing the period.
3. GET `/api/v1/branches/{branch}/payroll/runs/{id}`. An independent Manager posts version, decision (Approved or Rejected) and note to the run's `/review` endpoint. Rejection releases the period for correction. Employees can view approved and paid payslips.
4. A payer distinct from the reviewer posts version, expectedNet, method and reference to the run's `/pay` endpoint. Settlement updates advance balances, posts the ledger and records payment atomically. Bank transfers and cheques record external payments. Cash requires an open drawer and sufficient funds.
5. Read `liabilities?period=YYYY-MM&fund=EPF` and send the returned amount and payments with fund, period, method, reference and note to `remitPayroll`. Each batch covers up to 100 payslips. Fetch the next batch when more is true. A changed selection requires a fresh check.

## Branch API

Use the `/api/v1/finance/` prefix. Monthly reports default to the current business month.

* Staff commands include `saveEmployment`, `exitEmployee`, `staffFile`, `closeStaffFile`, `vacancy`, `applicant`, `application`.
* Time and leave commands include `markShift`, `correctShift`, `schedule`, `cancelSchedule`, `requestLeave`, `applyLeave`, `decideLeave`, `cancelLeave`.
* Pay commands include `savePayPolicy`, `payItem`, `cancelPayItem`, `staffLoan`, `preparePayroll`, `reviewPayroll`, `payPayroll`, `remitPayroll`.
* GET reports include `employees`, `staffFiles`, `recruitment`, `attendance`, `leaveRequests`, `payPolicies`, `payrollRuns`, `payrollRun`, `eligibility`, `liabilities`, `advances`, `salaryPayments`.
