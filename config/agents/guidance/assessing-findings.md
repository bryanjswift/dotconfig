# Assessing review findings

Judge the problem independently of the proposed fix. What holds up under
scrutiny and what warrants action are separate questions. You can confirm a
test case is missing and still dismiss the finding.

Apply these tests in order to each finding at the revision the skill names.
Stop when you reach an outcome and give the reason.

## 1. Real?

Check the source against the applicable requirement. Trace callers and guard
conditions, inspect test assertions, or read the commit message and its
references. Separate the observation from the claimed consequence. What can
trigger it today, and what goes wrong? A reachable failure needn't have
happened yet.

**Dismiss** contradicted claims. For a mixed claim, continue with the part
that holds. If verification needs outside evidence, describe the check that
would settle it and assess whether the risk warrants investigating.

## 2. Worth it?

What do we lose by leaving this alone? Correctness or security defects, data
loss, unmet requirements, failing checks and false commit messages warrant
action. Naming, structure or style changes earn their place when a documented
standard calls for them or a small change makes the code plainly clearer.
**Dismiss** matters of taste and guards against inputs no caller can produce.

For preventive changes, name the change that would introduce the failure.
How likely is that change to happen **and go unnoticed**? Check what existing
tests, types and other safeguards would catch. For a missing test, name a
plausible regression that would pass the existing suite but fail the proposed
test. A bug that already slipped through is strong evidence.

Weigh the harm the change would prevent against the cost and risks of adding
and maintaining it. **Dismiss** if the benefit doesn't justify the cost.
A conceivable failure or a cheap fix alone is insufficient.

## 3. Created by the branch?

Compare with the branch's starting point. Continue for a problem the branch
introduces, a requirement of its spec or ticket it leaves unmet, or a
problem in one of its commit messages. **Follow up separately** for a
pre-existing problem worth addressing, even in a file the branch touches.

## 4. Settled?

Look for an earlier decision about the finding in this branch's previous
reviews, the ticket, the handoff packet and the commit messages. **Dismiss** a
finding that was already decided, unless there's new evidence, and cite the
decision.

Consider the smallest change that would address the supported concern, even
if the reviewer proposes more. Choose **Decision needed** if it changes what
users see, changes an interface, widens scope, requires a choice the spec
and prior decisions leave open, or depends on outside verification.
Otherwise the outcome is **Fix**: the change belongs on this branch.

# Discussing findings with me

Take the findings that need a fix or my decision one at a time, most important
first. List the dismissals together, one line each, so I can pull any back.
