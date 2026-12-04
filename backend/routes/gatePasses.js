import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { dbc, NO_ID, generatePassNumber, logAudit, upsertMasterItems, findActiveVendor, INWARD_TYPES, DOCUMENT_TYPES, UNITS } from '../data/db.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { hasRole } from '../lib/roles.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { HttpError } from '../lib/httpError.js';
import {
  OPEN_STATUSES, canSeePass, scopeFilter, withScope, canApproveSendBack, outstandingQty,
  STATS_PROJECTION, computeStats,
} from '../lib/passRules.js';

const router = Router();
router.use(authMiddleware);

// Visibility (who sees which pass) lives in lib/passRules.js: canSeePass for
// one pass in hand, scopeFilter for database queries.

// ─── SAVE (optimistic concurrency) ────────────────────────────────────────────
// Every pass change is read → change in memory → save the whole document. Two
// people acting on the same pass at once (the receiver writing off while the
// gate logs the return, two guards marking the same pass out) would otherwise
// silently overwrite each other's work. Each save bumps `version` and only
// lands if the stored version is still the one that was read; otherwise the
// request fails with 409 and the user reloads. Rows saved before versioning
// existed have no `version` field — their first save starts it at 1.
async function savePass(pass) {
  const readVersion = pass.version;
  const next = { ...pass, version: (readVersion || 0) + 1 };
  const { matchedCount } = await dbc('gatePasses').replaceOne(
    { id: pass.id, version: readVersion ?? { $exists: false } },
    next,
  );
  if (!matchedCount) {
    throw new HttpError(409, 'Someone else updated this pass a moment ago. Reload it and try again.');
  }
  pass.version = next.version;
}

// Reference data used to enrich passes with user/branch/department names —
// fetched once per request, not once per pass.
async function getRefs() {
  const [users, branches, departments] = await Promise.all([
    dbc('users').find({}, NO_ID).toArray(),
    dbc('branches').find({}, NO_ID).toArray(),
    dbc('departments').find({}, NO_ID).toArray(),
  ]);
  // Map lookups so enriching a list of passes isn't O(passes × users)
  return {
    users, branches, departments,
    userById:   new Map(users.map(u => [u.id, u])),
    branchById: new Map(branches.map(b => [b.id, b])),
    deptById:   new Map(departments.map(d => [d.id, d])),
  };
}

// ─── LIST FILTER HELPERS ──────────────────────────────────────────────────────
// Gate events a pass carries. All are ISO strings (toISOString), so ISO
// bounds compare correctly as plain text in the database.
const ACTIVITY_FIELDS = [
  'createdAt', 'outwardLog.loggedAt', 'inwardLog.loggedAt', 'receivedLog.loggedAt', 'returnOutwardLog.loggedAt',
];
const LIST_LIMIT_MAX = 5000;

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Query-string values are strings — or arrays/objects when crafted
// (?status[$ne]=x). Anything but a plain string is dropped so a parameter can
// never smuggle a query operator into the database filter.
const str = v => (typeof v === 'string' ? v.trim() : '');

// { $gte, $lt } over ISO strings; `to` is exclusive.
function isoRange(from, to) {
  const range = {};
  for (const [op, raw] of [['$gte', from], ['$lt', to]]) {
    if (!raw) continue;
    const d = new Date(raw);
    if (isNaN(d.getTime())) throw new HttpError(400, `Not a valid date: ${raw}`);
    range[op] = d.toISOString();
  }
  return range;
}

// The list page's search box: pass number, purpose, outside party, item
// names, and branch / department names (resolved to ids from the small
// reference lists) — the same fields GatePassListPage matches on screen.
function searchClause(q, refs) {
  const rx = { $regex: escapeRegex(q), $options: 'i' };
  const term = q.toLowerCase();
  const or = [{ passNumber: rx }, { purpose: rx }, { destinationPerson: rx }, { 'items.itemName': rx }];
  const branchIds = refs.branches.filter(b => b.name?.toLowerCase().includes(term)).map(b => b.id);
  if (branchIds.length) or.push({ sourceBranch: { $in: branchIds } }, { destinationBranch: { $in: branchIds } });
  const deptIds = refs.departments.filter(d => d.name?.toLowerCase().includes(term)).map(d => d.id);
  if (deptIds.length) {
    or.push({ departmentId: { $in: deptIds } });
    // A pass without a department shows its creator's (see enrichPass)
    const creators = refs.users.filter(u => deptIds.includes(u.departmentId)).map(u => u.id);
    if (creators.length) or.push({ departmentId: { $in: [null, ''] }, createdBy: { $in: creators } });
  }
  return { $or: or };
}

// Keyset pagination for infinite scroll. Lists sort newest first by
// (createdAt, id); a page's `next` names its last pass, and the following page
// starts strictly after it — so passes created meanwhile at the top never
// shift later pages (no duplicates or gaps, unlike skipping N rows).
const cursorOf = p => `${p.createdAt}|${p.id}`;
function afterCursor(cursor) {
  const cut = cursor.lastIndexOf('|');
  const createdAt = cursor.slice(0, cut);
  const id = cursor.slice(cut + 1);
  if (cut < 1 || !id || isNaN(new Date(createdAt).getTime())) throw new HttpError(400, 'Invalid page cursor');
  return { $or: [{ createdAt: { $lt: createdAt } }, { createdAt, id: { $lt: id } }] };
}

// movementFor in frontend/src/components/Badges.jsx: 'in' = a direct inward
// entry, or — for branch-bound viewers — a transfer arriving at my branch from
// another one; everything else is 'out'.
function movementClause(movement, user) {
  const incoming = [{ type: 'inward' }];
  if (!hasRole(user, 'admin') && user.branch) {
    incoming.push({ direction: 'internal', destinationBranch: user.branch, sourceBranch: { $ne: user.branch } });
  }
  return movement === 'in' ? { $or: incoming } : { $nor: incoming };
}

// ─── GET ALL GATE PASSES ──────────────────────────────────────────────────────
// Filtered by the database — visibility included — instead of loading every
// pass. Every parameter is optional; with none, the response is every visible
// pass, newest first, exactly as before.
//   type, status, direction, departmentId   exact ('completed' also matches legacy 'closed')
//   branch          source OR destination branch
//   passNumber      substring, case-insensitive
//   q               search box (searchClause)
//   movement        'in' | 'out', relative to the viewer's branch
//   open=true       only OPEN_STATUSES
//   overdue=true    only late returnable passes still out
//   from, to        createdAt window (ISO; `to` exclusive)
//   activeFrom, activeTo   created OR any gate log stamped in the window
//   includeOpen=true       with activeFrom/activeTo: open passes too, whatever their dates
//   limit           newest N only — the response becomes { passes, hasMore, next }
//   before          with limit: the page after `next` of the previous page
router.get('/', asyncHandler(async (req, res) => {
  const qs = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, str(v)]));
  const refsP = getRefs();
  refsP.catch(() => {});   // awaited below; this only stops an early 400 leaving it unhandled
  const clauses = [scopeFilter(req.user)];

  if (qs.type)         clauses.push({ type: qs.type });
  // 'closed' was merged into 'completed' — filtering by either matches both,
  // so legacy rows stored as 'closed' keep appearing under Completed.
  if (qs.status)       clauses.push({ status: { $in: ['completed', 'closed'].includes(qs.status) ? ['completed', 'closed'] : [qs.status] } });
  if (qs.direction)    clauses.push({ direction: qs.direction });
  if (qs.departmentId) clauses.push({ departmentId: qs.departmentId });
  if (qs.branch)       clauses.push({ $or: [{ sourceBranch: qs.branch }, { destinationBranch: qs.branch }] });
  if (qs.passNumber)   clauses.push({ passNumber: { $regex: escapeRegex(qs.passNumber), $options: 'i' } });
  if (qs.q)            clauses.push(searchClause(qs.q, await refsP));
  if (qs.movement === 'in' || qs.movement === 'out') clauses.push(movementClause(qs.movement, req.user));
  if (qs.open === 'true') clauses.push({ status: { $in: OPEN_STATUSES } });
  // Candidates only — lateness itself is decided below by enrichPass
  if (qs.overdue === 'true') clauses.push({
    type: 'outward', status: { $in: ['in_transit', 'partial_return'] }, expectedReturnDate: { $nin: [null, ''] },
  });
  if (qs.from || qs.to) clauses.push({ createdAt: isoRange(qs.from, qs.to) });
  if (qs.activeFrom || qs.activeTo) {
    const range = isoRange(qs.activeFrom, qs.activeTo);
    const active = { $or: ACTIVITY_FIELDS.map(f => ({ [f]: range })) };
    clauses.push(qs.includeOpen === 'true' ? { $or: [active, { status: { $in: OPEN_STATUSES } }] } : active);
  }

  if (qs.before) clauses.push(afterCursor(qs.before));

  const n = parseInt(qs.limit, 10);
  const limit = n > 0 ? Math.min(n, LIST_LIMIT_MAX) : 0;
  let cursor = dbc('gatePasses').find(withScope(...clauses), NO_ID).sort({ createdAt: -1, id: -1 });
  // The overdue cut happens after enrichment, so it can't be capped earlier —
  // its candidates (open returnable legs with a due date) are few anyway.
  if (limit && qs.overdue !== 'true') cursor = cursor.limit(limit + 1);
  const [docs, refs] = await Promise.all([cursor.toArray(), refsP]);
  let passes = docs.map(p => enrichPass(p, refs));
  if (qs.overdue === 'true') passes = passes.filter(p => p.isOverdue);

  if (!limit) return res.json(passes);
  const page = passes.slice(0, limit);
  const hasMore = passes.length > limit;
  res.json({ passes: page, hasMore, next: hasMore ? cursorOf(page[page.length - 1]) : null });
}));

// ─── GET SINGLE ───────────────────────────────────────────────────────────────
router.get('/:id', asyncHandler(async (req, res) => {
  if (req.params.id === 'meta') return res.status(404).json({ error: 'Not found' });
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });
  // Enforce the same branch scoping as the list view. Return 404 (not 403) so a
  // user can't probe which pass ids exist outside their branch.
  if (!canSeePass(pass, req.user)) {
    return res.status(404).json({ error: 'Gate pass not found' });
  }
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── CREATE (OUTWARD ONLY) ────────────────────────────────────────────────────
// The outside party on an external pass — the outward "To" — must come from
// the admin-maintained vendor list (same rule as the inward "Received From"):
// free text is rejected so every pass names the party under its one list
// spelling. The client sends the picked vendor's id plus its name; an
// exactly-typed known name (no id) resolves too. Returns { vendor } or
// { error } for the caller to turn into a 400.
async function requireListedVendor({ vendorId, name }) {
  const typed = String(name || '').trim();
  if (!vendorId && !typed)
    return { error: 'Select who the items are going to — pick a vendor from the list' };
  const vendor = await findActiveVendor({ id: vendorId, name: typed });
  if (!vendor)
    return { error: `"${typed || vendorId}" is not in the vendor list — pick a vendor from the list, or ask an admin to add it` };
  return { vendor };
}

// Staff/managers create OUTWARD passes only. Inward is not a request flow:
// Security (time_office) logs it directly at the gate via POST /inward below.
// Staff must ROUTE their request to a chosen approver: their own department's
// manager, or any supermanager of their branch. Managers, supermanagers and
// admins self-approve on creation — unless they pass saveAsDraft, which holds
// it at 'draft' instead so they can keep changing it before deciding (see
// PATCH /:id/submit-draft below to finalize one).
router.post('/', requireRole('admin', 'supermanager', 'manager', 'staff'), asyncHandler(async (req, res) => {
  const {
    type, direction, sourceBranch, destinationBranch,
    destinationPerson, vendorId, returnable, purpose, items,
    expectedReturnDate, remarks, linkedPassId, approverId, saveAsDraft,
  } = req.body;

  if (!type || !direction || !items?.length)
    return res.status(400).json({ error: 'type, direction, and items are required' });
  if (type === 'inward')
    return res.status(400).json({ error: 'Inward entries are logged directly by Security at the gate, not requested here' });
  if (type !== 'outward')
    return res.status(400).json({ error: 'type must be outward' });
  if (!['internal', 'external'].includes(direction))
    return res.status(400).json({ error: 'direction must be internal or external' });
  if (!purpose?.trim())
    return res.status(400).json({ error: 'Purpose is required' });

  for (const li of items) {
    if (!li.itemName?.trim()) return res.status(400).json({ error: 'Each item must have a name' });
    if (!li.quantity || li.quantity <= 0) return res.status(400).json({ error: 'Quantity must be > 0' });
    if (li.rate != null && li.rate !== '' && Number(li.rate) < 0)
      return res.status(400).json({ error: `Rate cannot be negative for "${li.itemName}"` });
  }

  // Source branch is the author's branch; only admins may author for another
  // branch, and every branch reference must be real and active.
  const srcBranchId = (hasRole(req.user, 'admin') && sourceBranch) ? sourceBranch : req.user.branch;
  const srcBranch = await dbc('branches').findOne({ id: srcBranchId, active: { $ne: false } }, NO_ID);
  if (!srcBranch) return res.status(400).json({ error: 'Source branch not found or inactive' });

  let destBranch = null;
  if (direction === 'internal') {
    destBranch = await dbc('branches').findOne({ id: destinationBranch, active: { $ne: false } }, NO_ID);
    if (!destBranch) return res.status(400).json({ error: 'Select a valid destination branch' });
    if (destBranch.id === srcBranchId)
      return res.status(400).json({ error: 'Destination branch must differ from the source branch' });
  }
  let vendor = null;
  if (direction === 'external') {
    const picked = await requireListedVendor({ vendorId, name: destinationPerson });
    if (picked.error) return res.status(400).json({ error: picked.error });
    vendor = picked.vendor;
  }
  if (returnable && expectedReturnDate && isNaN(new Date(expectedReturnDate).getTime()))
    return res.status(400).json({ error: 'Expected return date is not a valid date' });

  const selfApproving = hasRole(req.user, 'manager', 'supermanager', 'admin');
  // A draft is only meaningful for someone who'd otherwise self-approve —
  // staff already get a holding state (pending) with a real approver queue.
  const asDraft = !!saveAsDraft && selfApproving;

  // Staff route the request to a specific approver of their choosing
  let approver = null;
  if (!selfApproving) {
    if (!approverId)
      return res.status(400).json({ error: 'Select who should approve this pass' });
    approver = await dbc('users').findOne({ id: approverId, active: { $ne: false } }, NO_ID);
    if (!approver || !hasRole(approver, 'manager', 'supermanager'))
      return res.status(400).json({ error: 'Approver must be a manager or supermanager' });
    if (approver.branch !== srcBranchId)
      return res.status(400).json({ error: 'Approver must belong to your branch' });
    // Supermanagers approve branch-wide; a plain manager only for their own department
    if (!hasRole(approver, 'supermanager') && approver.departmentId !== req.user.departmentId)
      return res.status(400).json({ error: 'A manager approver must be from your own department' });
  }

  const now = new Date().toISOString();

  const newPass = {
    id: uuidv4(),
    passNumber: await generatePassNumber({ type, direction, returnable: returnable ?? false, branchCode: srcBranch.code }),
    type,
    direction,
    status: asDraft ? 'draft' : (selfApproving ? 'approved' : 'pending'),
    createdBy: req.user.id,
    departmentId: req.user.departmentId || null,
    approverId: selfApproving ? null : approver.id,   // who the staff routed it to
    sourceBranch:      srcBranchId,
    destinationBranch: direction === 'internal' ? destBranch.id : null,
    destinationPerson: vendor?.name || null,   // outside party, under its vendor-list spelling
    vendorId: vendor?.id || null,
    returnable: returnable ?? false,
    purpose: purpose.trim(),
    createdAt: now,
    approvedBy:  (selfApproving && !asDraft) ? req.user.id : null,
    approvedAt:  (selfApproving && !asDraft) ? now : null,
    autoApproved: selfApproving && !asDraft,
    expectedReturnDate: (returnable && expectedReturnDate) ? expectedReturnDate : null,
    linkedPassId: linkedPassId || null,
    earlyReturn: false,
    outwardLog:  null,  // set by source-branch Time Office when item physically leaves
    inwardLog:   null,  // set by source-branch Time Office when item returns
    receivedLog: null,  // set by DESTINATION-branch Time Office on internal transfers (with dept + receiver)
    sendBackRequest:  null,  // receiver asking for the send-back, awaiting a manager
    returnRequest:    null,  // the approved send-back on a returnable transfer
    returnOutwardLog: null,  // destination gate marking the return out
    items: items.map(li => {
      const quantity = Number(li.quantity);
      const rate = (li.rate != null && li.rate !== '') ? Number(li.rate) : null;
      return {
        itemId:   li.itemId   || null,
        itemName: li.itemName.trim(),
        code:     li.code?.trim() || '',
        unit:     li.unit     || 'pcs',
        quantity,
        rate,
        amount:   rate != null ? Math.round(rate * quantity * 100) / 100 : null,
        serialNo: li.serialNo?.trim() || '',
        remarks:  li.remarks?.trim()  || '',
        returnedQuantity: 0,
        closedQuantity: 0,   // qty written off (lost/damaged/etc.) by Time Office
      };
    }),
    remarks: remarks?.trim() || '',
    version: 1,   // bumped by every savePass
  };

  await dbc('gatePasses').insertOne({ ...newPass });
  // Grow the shared items master with any names it doesn't know yet
  try { await upsertMasterItems(newPass.items, req.user.id); } catch { /* non-fatal */ }
  await logAudit('CREATE_PASS', req.user.id, newPass.id, {
    passNumber:   newPass.passNumber,
    autoApproved: newPass.autoApproved,
  });
  res.status(201).json(enrichPass(newPass, await getRefs()));
}));

// ─── SECURITY: LOG NEW INWARD DIRECTLY ────────────────────────────────────────
// When goods arrive at the gate, Security (time_office) logs the inward on the
// spot — no request, no approval. The record is created already 'completed'
// with the inwardLog stamped, exactly like a physical gate register entry.
router.post('/inward', requireRole('time_office', 'admin'), asyncHandler(async (req, res) => {
  const {
    branchId, departmentId, receiverId, inwardType,
    documentType, documentNo, documents, barcodeRef,
    carriedBy, carrierMobile, sourceParty, vendorId, remarks, items, gst,
  } = req.body;

  if (!inwardType || !INWARD_TYPES.some(t => t.id === inwardType))
    return res.status(400).json({ error: `inwardType must be one of: ${INWARD_TYPES.map(t => t.id).join(', ')}` });
  if (!carriedBy?.trim())
    return res.status(400).json({ error: 'Carried by (person who brought the items) is required' });

  // Documents: goods often arrive with several papers at once (invoice +
  // delivery challan + courier slip…), so `documents` is an array of
  // { type, number }. The legacy single documentType/documentNo pair is folded
  // in for older clients. Blank rows are dropped; half-filled ones error.
  const rawDocs = Array.isArray(documents) && documents.length
    ? documents
    : (documentType && documentType !== 'None' && documentNo?.trim()
      ? [{ type: documentType, number: documentNo }]
      : []);
  const docs = [];
  for (const d of rawDocs) {
    const number = String(d?.number ?? '').trim();
    const type = d?.type;
    if (!number && (!type || type === 'None')) continue;
    if (!type || type === 'None')
      return res.status(400).json({ error: `Pick a document type for "${number}"` });
    if (!DOCUMENT_TYPES.includes(type))
      return res.status(400).json({ error: `Document type must be one of: ${DOCUMENT_TYPES.join(', ')}` });
    if (!number)
      return res.status(400).json({ error: `Enter the ${type} number (or remove that document row)` });
    docs.push({ type, number });
  }

  const branch = await dbc('branches').findOne({ id: branchId, active: { $ne: false } }, NO_ID);
  if (!branch) return res.status(400).json({ error: 'Select a valid receiving branch' });
  // Gate operators are branch-bound: only admins log arrivals for another branch
  if (!hasRole(req.user, 'admin') && branch.id !== req.user.branch)
    return res.status(403).json({ error: 'You can only log inward entries for your own branch' });

  const dept = await dbc('departments').findOne({ id: departmentId, active: { $ne: false } }, NO_ID);
  if (!dept) return res.status(400).json({ error: 'Select a valid receiving department' });
  if (dept.branchId !== branch.id)
    return res.status(400).json({ error: 'Department must belong to the selected branch' });

  const receiver = await dbc('users').findOne({ id: receiverId, active: { $ne: false } }, NO_ID);
  if (!receiver) return res.status(400).json({ error: 'Select a valid receiver' });
  if (receiver.branch !== branch.id)
    return res.status(400).json({ error: 'Receiver must belong to the selected branch' });
  if (receiver.role === 'time_office')
    return res.status(400).json({ error: 'The receiver must be a staff member taking custody, not gate security' });

  // "Received From" is mandatory and must come from the admin-maintained
  // vendor list — free text is rejected so the register only ever carries one
  // spelling per party. The client sends the picked vendor's id plus its name;
  // an exactly-typed known name (no id) resolves too.
  const typedParty = String(sourceParty || '').trim();
  if (!vendorId && !typedParty)
    return res.status(400).json({ error: 'Received From is required — pick a vendor from the list' });
  const vendor = await findActiveVendor({ id: vendorId, name: typedParty });
  if (!vendor)
    return res.status(400).json({ error: `"${typedParty || vendorId}" is not in the vendor list — pick a vendor from the list, or ask an admin to add it` });

  if (!Array.isArray(items) || !items.length)
    return res.status(400).json({ error: 'Add at least one item' });
  for (const li of items) {
    if (!li.itemName?.trim()) return res.status(400).json({ error: 'Each item must have a description' });
    if (!li.quantity || Number(li.quantity) <= 0) return res.status(400).json({ error: `Quantity must be > 0 for "${li.itemName}"` });
    if (li.rate != null && li.rate !== '' && Number(li.rate) < 0)
      return res.status(400).json({ error: `Rate cannot be negative for "${li.itemName}"` });
  }
  if (gst != null && gst !== '' && !(Number(gst) >= 0 && Number(gst) <= 100))
    return res.status(400).json({ error: 'GST % must be between 0 and 100' });

  const now = new Date().toISOString();
  const typeLabel = INWARD_TYPES.find(t => t.id === inwardType).label;
  const returnable = inwardType === 'returnable';
  const docsLabel = docs.map(d => `${d.type} ${d.number}`).join(', ');

  const newPass = {
    id: uuidv4(),
    passNumber: await generatePassNumber({ type: 'inward', direction: 'external', returnable, branchCode: branch.code }),
    type: 'inward',
    direction: 'external',
    status: 'completed',
    createdBy: req.user.id,
    departmentId: dept.id,
    sourceBranch: null,
    destinationBranch: branch.id,
    destinationPerson: vendor.name,   // vendor / party the goods came from (list spelling)
    vendorId: vendor.id,
    returnable,
    purpose: docsLabel ? `${typeLabel} — ${docsLabel}` : typeLabel,
    createdAt: now,
    approvedBy: null, approvedAt: null, autoApproved: false,
    expectedReturnDate: null,
    linkedPassId: null,
    earlyReturn: false,
    inwardType,
    // One GST % (off the arrival document) applied to the whole items total —
    // inward entries only; readers derive the GST amount from the items' sum
    gst: (gst != null && gst !== '') ? Number(gst) : null,
    documents: docs,
    // Legacy mirror of the FIRST document, so pre-multi-document rows and any
    // reader still on documentType/documentNo keep working unchanged
    documentType: docs[0]?.type || 'None',
    documentNo:   docs[0]?.number || '',
    barcodeRef:   barcodeRef?.trim()  || '',
    carriedBy:    carriedBy.trim(),
    carrierMobile: carrierMobile?.trim() || '',
    receiverId: receiver.id,
    outwardLog: null,
    inwardLog: {
      loggedAt: now,
      loggedBy: req.user.id,
      guardName: req.user.name,
      remarks: remarks?.trim() || '',
    },
    items: items.map(li => {
      const quantity = Number(li.quantity);
      const rate = (li.rate != null && li.rate !== '') ? Number(li.rate) : null;
      return {
        itemId:   null,
        itemName: li.itemName.trim(),
        code:     li.code?.trim() || '',
        unit:     UNITS.includes(li.unit) ? li.unit : 'pcs',
        quantity,
        rate,
        amount:   rate != null ? Math.round(rate * quantity * 100) / 100 : null,
        serialNo: li.serialNo?.trim() || '',
        remarks:  li.remarks?.trim()  || '',
        returnedQuantity: 0,
        closedQuantity: 0,
      };
    }),
    remarks: remarks?.trim() || '',
    version: 1,   // bumped by every savePass
  };

  await dbc('gatePasses').insertOne({ ...newPass });
  // Grow the shared items master with any names it doesn't know yet (the
  // vendor list is fixed — admins maintain it, so nothing is added here)
  try { await upsertMasterItems(newPass.items, req.user.id); } catch { /* non-fatal */ }
  await logAudit('LOG_INWARD_DIRECT', req.user.id, newPass.id, {
    passNumber: newPass.passNumber,
    inwardType,
    receiverId: receiver.id,
  });
  res.status(201).json(enrichPass(newPass, await getRefs()));
}));

// If the routed approver is gone (deactivated, moved to another branch, or
// demoted), the exact-approver rule would strand the pass in pending forever.
// This checks whether the stored approver can still act — when they can't,
// callers fall back to the legacy rule (any manager/supermanager of the
// source branch).
async function approverStillValid(pass) {
  if (!pass.approverId) return false;
  return canActForSource(await dbc('users').findOne({ id: pass.approverId }, NO_ID), pass);
}

// An approver who can still act for the pass's source branch: active, still a
// manager/supermanager, still at that branch.
function canActForSource(user, pass) {
  return !!user && user.active !== false &&
    hasRole(user, 'manager', 'supermanager') && user.branch === pass.sourceBranch;
}

// ─── APPROVE / REJECT ─────────────────────────────────────────────────────────
router.patch('/:id/status', requireRole('manager', 'supermanager', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  const { action } = req.body;
  if (!['approve', 'reject'].includes(action))
    return res.status(400).json({ error: 'action must be approve or reject' });
  if (pass.status !== 'pending')
    return res.status(400).json({ error: 'Only pending passes can be approved/rejected' });
  // Goods LEAVE the source branch — only that branch authorizes it, and when
  // the creator routed the request to a specific approver, only THAT person
  // (or an admin) may decide it.
  if (!hasRole(req.user, 'admin')) {
    if (pass.sourceBranch !== req.user.branch)
      return res.status(403).json({ error: 'Only the source branch can approve this pass' });
    if (pass.approverId && pass.approverId !== req.user.id && await approverStillValid(pass))
      return res.status(403).json({ error: 'This pass is routed to a specific approver' });
  }

  pass.status     = action === 'approve' ? 'approved' : 'rejected';
  pass.approvedBy = req.user.id;
  pass.approvedAt = new Date().toISOString();
  pass.autoApproved = false;

  await savePass(pass);
  await logAudit(action.toUpperCase(), req.user.id, pass.id, { passNumber: pass.passNumber });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── CREATOR/MANAGER/ADMIN: REVISE A PENDING, DRAFT OR APPROVED PASS ─────────
// Before the items physically leave, a pass can still be corrected — items,
// destination, outward type, dates, purpose. Allowed while status is
// 'pending', 'draft', or 'approved' (as long as the gate hasn't marked the
// items out or LOCKED the pass — see /gate-lock below). The pass number never
// changes on revision — it is the printed/quoted identifier.
// A draft is private, so only its own creator (or admin) may touch it. A
// pending pass may also be edited by: the staff member who created it (fixing
// their own mistake before anyone acts on it), or the branch manager/approver
// (same authority rule as approval — source branch only, and a routed pass
// only its chosen approver, unless they're the creator). An APPROVED pass is
// the approver's responsibility, so only a manager/supermanager with approval
// authority (or admin) may edit it — not the staff creator.
router.patch('/:id/revise', requireRole('manager', 'supermanager', 'admin', 'staff'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });
  if (!['pending', 'draft', 'approved'].includes(pass.status))
    return res.status(400).json({ error: 'Only pending, draft or approved passes can be edited; this one is already ' + pass.status });
  const isCreator = req.user.id === pass.createdBy;
  if (pass.status === 'draft') {
    if (!hasRole(req.user, 'admin') && !isCreator)
      return res.status(403).json({ error: 'Only the person who created this draft can edit it' });
  } else if (pass.status === 'approved') {
    // The window closes the moment the items leave the gate, and Time Office
    // can close it earlier by locking the pass.
    if (pass.type !== 'outward' || pass.outwardLog)
      return res.status(400).json({ error: 'The items have already left the gate — this pass can no longer be edited' });
    if (pass.gateLock?.locked)
      return res.status(403).json({ error: 'Time Office has locked this pass — only they can unlock it for changes' });
    if (!hasRole(req.user, 'admin')) {
      if (!hasRole(req.user, 'manager', 'supermanager'))
        return res.status(403).json({ error: 'Only a manager/supermanager can edit an approved pass' });
      if (pass.sourceBranch !== req.user.branch)
        return res.status(403).json({ error: 'Only the source branch can edit this pass' });
      if (pass.approverId && pass.approverId !== req.user.id && await approverStillValid(pass))
        return res.status(403).json({ error: 'This pass is routed to a specific approver' });
    }
  } else if (!hasRole(req.user, 'admin') && !isCreator) {
    // Anyone other than the creator must be an approver of the source branch —
    // a plain staff member has no business editing someone else's request.
    if (!hasRole(req.user, 'manager', 'supermanager'))
      return res.status(403).json({ error: 'Only the pass creator or a manager/supermanager can edit this pass' });
    if (pass.sourceBranch !== req.user.branch)
      return res.status(403).json({ error: 'Only the source branch can edit this pass' });
    if (pass.approverId && pass.approverId !== req.user.id && await approverStillValid(pass))
      return res.status(403).json({ error: 'This pass is routed to a specific approver' });
  }

  const {
    direction, destinationBranch, destinationPerson, vendorId,
    returnable, purpose, items, expectedReturnDate, remarks,
  } = req.body;

  if (!['internal', 'external'].includes(direction))
    return res.status(400).json({ error: 'direction must be internal or external' });
  if (!purpose?.trim())
    return res.status(400).json({ error: 'Purpose is required' });
  if (direction === 'internal') {
    const destBranch = await dbc('branches').findOne({ id: destinationBranch, active: { $ne: false } }, NO_ID);
    if (!destBranch) return res.status(400).json({ error: 'Select a valid destination branch' });
    if (destBranch.id === pass.sourceBranch)
      return res.status(400).json({ error: 'Destination branch must differ from the source branch' });
  }
  let vendor = null;
  if (direction === 'external') {
    const picked = await requireListedVendor({ vendorId, name: destinationPerson });
    if (picked.error) return res.status(400).json({ error: picked.error });
    vendor = picked.vendor;
  }
  if (returnable && expectedReturnDate && isNaN(new Date(expectedReturnDate).getTime()))
    return res.status(400).json({ error: 'Expected return date is not a valid date' });
  if (!Array.isArray(items) || !items.length)
    return res.status(400).json({ error: 'Add at least one item' });
  for (const li of items) {
    if (!li.itemName?.trim()) return res.status(400).json({ error: 'Each item must have a name' });
    if (!li.quantity || li.quantity <= 0) return res.status(400).json({ error: 'Quantity must be > 0' });
    if (li.rate != null && li.rate !== '' && Number(li.rate) < 0)
      return res.status(400).json({ error: `Rate cannot be negative for "${li.itemName}"` });
  }

  pass.direction         = direction;
  pass.destinationBranch = direction === 'internal' ? destinationBranch : null;
  pass.destinationPerson = vendor?.name || null;   // outside party, under its vendor-list spelling
  pass.vendorId          = vendor?.id || null;
  pass.returnable        = !!returnable;
  pass.expectedReturnDate = (pass.returnable && expectedReturnDate) ? expectedReturnDate : null;
  pass.purpose = purpose.trim();
  pass.remarks = remarks?.trim() || '';
  pass.items = items.map(li => {
    const quantity = Number(li.quantity);
    const rate = (li.rate != null && li.rate !== '') ? Number(li.rate) : null;
    return {
      itemId:   li.itemId   || null,
      itemName: li.itemName.trim(),
      code:     li.code?.trim() || '',
      unit:     li.unit     || 'pcs',
      quantity,
      rate,
      amount:   rate != null ? Math.round(rate * quantity * 100) / 100 : null,
      serialNo: li.serialNo?.trim() || '',
      remarks:  li.remarks?.trim()  || '',
      returnedQuantity: 0,
      closedQuantity: 0,
    };
  });
  pass.editedBy = req.user.id;
  pass.editedAt = new Date().toISOString();

  await savePass(pass);
  await logAudit('REVISE_PASS', req.user.id, pass.id, { passNumber: pass.passNumber });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── TIME OFFICE: LOCK / UNLOCK AN APPROVED PASS ─────────────────────────────
// While an approved pass waits at the gate, its manager can still correct it
// (see /revise above). The gate controls that window: LOCK freezes the pass so
// the manager can't edit; UNLOCK sends it back to the manager for changes.
// Only Time Office of the source branch (or admin) can do either — a manager
// can never unlock a pass the gate has locked. The whole thing is moot once
// the items physically leave (outwardLog), which locks the pass for good.
router.patch('/:id/gate-lock', requireRole('time_office', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  // Authorization first, so state details never leak to the wrong gate
  if (!hasRole(req.user, 'admin') && pass.sourceBranch !== req.user.branch)
    return res.status(403).json({ error: 'Only the source branch gate can lock or unlock this pass' });

  const { action, remarks } = req.body;
  if (!['lock', 'unlock'].includes(action))
    return res.status(400).json({ error: 'action must be lock or unlock' });
  if (pass.type !== 'outward' || pass.status !== 'approved' || pass.outwardLog)
    return res.status(400).json({ error: 'Only approved passes still waiting at the gate can be locked or unlocked' });

  const now = new Date().toISOString();
  if (action === 'lock') {
    if (pass.gateLock?.locked)
      return res.status(400).json({ error: 'This pass is already locked' });
    pass.gateLock = { locked: true, lockedBy: req.user.id, lockedAt: now, remarks: remarks?.trim() || '' };
  } else {
    if (!pass.gateLock?.locked)
      return res.status(400).json({ error: 'This pass is not locked' });
    // Keep who locked it and when — the unlock remark is the send-back note
    // the manager reads to know what to fix.
    pass.gateLock = {
      ...pass.gateLock,
      locked: false,
      unlockedBy: req.user.id,
      unlockedAt: now,
      remarks: remarks?.trim() || '',
    };
  }

  await savePass(pass);
  await logAudit(action === 'lock' ? 'LOCK_PASS' : 'UNLOCK_PASS', req.user.id, pass.id, { passNumber: pass.passNumber });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── TIME OFFICE: REJECT AT THE GATE ─────────────────────────────────────────
// The gate is the last check before anything leaves. When what turns up
// doesn't match the pass — or shouldn't go out at all — Security can refuse
// it outright instead of sending it back for a fix (/gate-lock unlock). This
// is terminal: the pass ends as 'rejected' exactly like a manager rejection,
// but the manager's approval stays on record and the gate's refusal is kept
// separately, with a mandatory reason, since it overrides that approval.
// Same window and authority as lock/unlock: an approved outward pass whose
// items haven't left yet, decided by the SOURCE branch gate (or admin).
router.patch('/:id/gate-reject', requireRole('time_office', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  // Authorization first, so state details never leak to the wrong gate
  if (!hasRole(req.user, 'admin') && pass.sourceBranch !== req.user.branch)
    return res.status(403).json({ error: 'Only the source branch gate can reject this pass' });
  if (pass.type !== 'outward' || pass.status !== 'approved' || pass.outwardLog)
    return res.status(400).json({ error: 'Only approved passes still waiting at the gate can be rejected' });

  const remarks = typeof req.body?.remarks === 'string' ? req.body.remarks.trim() : '';
  if (!remarks) return res.status(400).json({ error: 'A reason is required to reject a pass at the gate' });

  pass.status = 'rejected';
  pass.gateRejection = { rejectedBy: req.user.id, rejectedAt: new Date().toISOString(), remarks };

  await savePass(pass);
  await logAudit('GATE_REJECT', req.user.id, pass.id, { passNumber: pass.passNumber, remarks });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── CREATOR: SUBMIT A DRAFT ─────────────────────────────────────────────────
// A draft only ever belongs to a self-approving role (manager/supermanager/
// admin), so finalizing it is exactly what creating it non-draft would have
// done: self-approve on the spot.
router.patch('/:id/submit-draft', requireRole('manager', 'supermanager', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });
  if (pass.status !== 'draft')
    return res.status(400).json({ error: 'Only a draft can be submitted; this one is already ' + pass.status });
  if (!hasRole(req.user, 'admin') && pass.createdBy !== req.user.id)
    return res.status(403).json({ error: 'Only the person who created this draft can submit it' });

  const now = new Date().toISOString();
  pass.status = 'approved';
  pass.approvedBy = req.user.id;
  pass.approvedAt = now;
  pass.autoApproved = true;

  await savePass(pass);
  await logAudit('SUBMIT_DRAFT', req.user.id, pass.id, { passNumber: pass.passNumber });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── ADMIN: EDIT PASS (for reports corrections) ─────────────────────────────
router.patch('/:id', requireRole('admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  const { purpose, remarks, expectedReturnDate } = req.body;
  const changed = {};

  if (purpose !== undefined) {
    if (!String(purpose).trim()) return res.status(400).json({ error: 'Purpose is required' });
    pass.purpose = String(purpose).trim();
    changed.purpose = true;
  }
  if (remarks !== undefined) {
    pass.remarks = String(remarks || '').trim();
    changed.remarks = true;
  }
  if (expectedReturnDate !== undefined) {
    if (!(pass.type === 'outward' && pass.returnable)) {
      return res.status(400).json({ error: 'expectedReturnDate can only be edited for returnable outward passes' });
    }
    pass.expectedReturnDate = expectedReturnDate ? String(expectedReturnDate) : null;
    changed.expectedReturnDate = true;
  }

  await savePass(pass);
  await logAudit('EDIT_PASS', req.user.id, pass.id, { passNumber: pass.passNumber, changed });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── TIME OFFICE: LOG OUTWARD (item leaves premises) ─────────────────────────
// Allowed on: type=outward passes in status=approved, by the gate of the
// SOURCE branch (time_office is branch-bound; admin can log anywhere).
// The gate counts what actually leaves and can change any line, up or down,
// or add items that turned up but aren't on the pass:
//   quantities = [{ index, quantity }] — how many of that item go out now
//                (0 = it stays behind). Lines not listed go as approved;
//                omitted entirely → everything as approved (older clients).
//   added      = [{ itemName, quantity, unit, code, rate, serialNo, remarks }]
//                — extra lines, appended to the pass like any other item.
// Any change needs a reason (the remarks). Each line's `quantity` then
// becomes what physically left — so receiving, send-back and returns all work
// from the real count — and the approved figures stay on record in
// quantityAdjustments (at: 'source_gate'; added lines carry added: true).
// Effect:
//   internal (branch→branch) → 'in_transit' — the destination branch must
//                              mark the items in via /receive
//   external non-returnable  → 'completed' (movement done)
//   external returnable      → 'in_transit' (waiting for return)
router.patch('/:id/log-outward', requireRole('time_office', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  // Authorization first, so state details never leak to the wrong gate
  if (!hasRole(req.user, 'admin') && pass.sourceBranch !== req.user.branch)
    return res.status(403).json({ error: 'Only the source branch gate can mark these items out' });
  if (pass.type !== 'outward')
    return res.status(400).json({ error: 'log-outward is only for outward passes' });
  if (pass.status !== 'approved')
    return res.status(400).json({ error: 'Pass must be in approved status to log outward movement' });
  if (pass.outwardLog)
    return res.status(400).json({ error: 'Outward movement already logged for this pass' });

  const { remarks, guardName, quantities = [], added = [] } = req.body;
  if (!guardName?.trim()) return res.status(400).json({ error: 'Gate host name is required' });
  if (!Array.isArray(quantities) || !Array.isArray(added))
    return res.status(400).json({ error: 'quantities and added must be arrays' });

  // Validate everything first; a line may be listed only once
  const going = new Map();
  for (const q of quantities) {
    const li = Number.isInteger(q?.index) ? pass.items[q.index] : undefined;
    if (!li) return res.status(400).json({ error: `No item at index ${q?.index}` });
    if (going.has(q.index)) return res.status(400).json({ error: `${li.itemName} is listed twice` });
    const qty = Number(q.quantity);
    if (!Number.isFinite(qty) || qty < 0)
      return res.status(400).json({ error: `Quantity going out must be 0 or more for "${li.itemName}"` });
    going.set(q.index, qty);
  }
  for (const li of added) {
    if (!li?.itemName?.trim()) return res.status(400).json({ error: 'Each added item needs a description' });
    if (!(Number(li.quantity) > 0)) return res.status(400).json({ error: `Quantity must be > 0 for "${li.itemName}"` });
    if (li.rate != null && li.rate !== '' && Number(li.rate) < 0)
      return res.status(400).json({ error: `Rate cannot be negative for "${li.itemName}"` });
  }
  if (!added.length && pass.items.every((li, i) => (going.get(i) ?? li.quantity) <= 0))
    return res.status(400).json({ error: 'At least one item must go out — if nothing is going, reject the pass at the gate instead' });
  const changes = [...going]
    .filter(([index, qty]) => qty !== pass.items[index].quantity)
    .map(([index, qty]) => ({ index, itemName: pass.items[index].itemName, from: pass.items[index].quantity, to: qty }));
  if ((changes.length || added.length) && !remarks?.trim())
    return res.status(400).json({ error: 'Add a remark saying why the items going out differ from the approved pass' });

  const loggedAt = new Date().toISOString();
  for (const c of changes) {
    const li = pass.items[c.index];
    li.quantity = c.to;
    li.amount = li.rate != null ? Math.round(li.rate * c.to * 100) / 100 : null;
  }
  for (const li of added) {
    const quantity = Number(li.quantity);
    const rate = (li.rate != null && li.rate !== '') ? Number(li.rate) : null;
    pass.items.push({
      itemId:   li.itemId   || null,
      itemName: li.itemName.trim(),
      code:     li.code?.trim() || '',
      unit:     UNITS.includes(li.unit) ? li.unit : 'pcs',
      quantity,
      rate,
      amount:   rate != null ? Math.round(rate * quantity * 100) / 100 : null,
      serialNo: li.serialNo?.trim() || '',
      remarks:  li.remarks?.trim()  || '',
      returnedQuantity: 0,
      closedQuantity: 0,
    });
    changes.push({ index: pass.items.length - 1, itemName: li.itemName.trim(), from: 0, to: quantity, added: true });
  }
  if (changes.length) {
    pass.quantityAdjustments = [...(pass.quantityAdjustments || []), {
      adjustedAt: loggedAt, adjustedBy: req.user.id, at: 'source_gate', reason: remarks.trim(), changes,
    }];
  }
  pass.outwardLog = {
    loggedAt,
    loggedBy: req.user.id,
    guardName: guardName.trim(),
    remarks:  remarks?.trim() || '',
  };
  const isBranchTransfer = pass.direction === 'internal' && pass.destinationBranch;
  pass.status = (pass.returnable || isBranchTransfer) ? 'in_transit' : 'completed';

  await savePass(pass);
  // Grow the shared items master with any added names it doesn't know yet
  if (added.length) {
    try { await upsertMasterItems(pass.items.slice(-added.length), req.user.id); } catch { /* non-fatal */ }
  }
  await logAudit('LOG_OUTWARD', req.user.id, pass.id, {
    passNumber: pass.passNumber,
    returnable: pass.returnable,
    ...(changes.length && { quantityChanges: changes }),
  });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── TIME OFFICE (DESTINATION BRANCH): RECEIVE A BRANCH TRANSFER ─────────────
// The receiving leg of an internal (branch→branch) outward pass. Once the
// source branch marks the items out, the pass shows up at the destination
// branch, whose gate marks the items IN here — recording WHICH department and
// WHICH user takes custody of the items.
// Effect:
//   non-returnable transfer → 'completed' (items delivered, movement done)
//   returnable transfer     → stays 'in_transit'/'partial_return' — the pass is
//                             now "with" the receiver, who must approve the
//                             send-back (/return-request) before the items go
//                             out through this gate again (/return-outward)
//                             and finally arrive back at the source (/log-inward)
router.patch('/:id/receive', requireRole('time_office', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  if (!(pass.type === 'outward' && pass.direction === 'internal' && pass.destinationBranch))
    return res.status(400).json({ error: 'Only internal branch-to-branch passes can be received' });
  if (!hasRole(req.user, 'admin') && pass.destinationBranch !== req.user.branch)
    return res.status(403).json({ error: 'Only the destination branch gate can mark these items in' });
  if (!pass.outwardLog)
    return res.status(400).json({ error: 'Items have not been marked out by the source branch yet' });
  if (pass.receivedLog)
    return res.status(400).json({ error: 'Items already marked in at the destination branch' });
  if (!['in_transit', 'partial_return'].includes(pass.status))
    return res.status(400).json({ error: `Cannot receive a pass in ${pass.status} status` });

  const { remarks, guardName, departmentId, receiverId } = req.body;
  if (!guardName?.trim()) return res.status(400).json({ error: 'Gate host name is required' });

  const dept = await dbc('departments').findOne({ id: departmentId, active: { $ne: false } }, NO_ID);
  if (!dept) return res.status(400).json({ error: 'Select the receiving department' });
  if (dept.branchId !== pass.destinationBranch)
    return res.status(400).json({ error: 'Department must belong to the destination branch' });

  const receiver = await dbc('users').findOne({ id: receiverId, active: { $ne: false } }, NO_ID);
  if (!receiver) return res.status(400).json({ error: 'Select who is receiving the items' });
  if (receiver.branch !== pass.destinationBranch)
    return res.status(400).json({ error: 'Receiver must belong to the destination branch' });
  if (receiver.role === 'time_office')
    return res.status(400).json({ error: 'The receiver must be a staff member taking custody, not gate security' });

  pass.receivedLog = {
    loggedAt: new Date().toISOString(),
    loggedBy: req.user.id,
    guardName: guardName.trim(),
    remarks:  remarks?.trim() || '',
    departmentId: dept.id,
    receiverId: receiver.id,
  };
  if (!pass.returnable) pass.status = 'completed';

  await savePass(pass);
  await logAudit('RECEIVE_TRANSFER', req.user.id, pass.id, {
    passNumber: pass.passNumber,
    destinationBranch: pass.destinationBranch,
    receiverId: receiver.id,
  });
  res.json(enrichPass(pass, await getRefs()));
}));

// Who approves a send-back: canApproveSendBack in lib/passRules.js.

// Writing items off is a manager's call: the receiver who took custody can
// request the send-back, but only a manager/supermanager of the destination
// branch can declare items gone.
function canWriteOffAtDestination(pass, user) {
  if (hasRole(user, 'admin')) return true;
  return hasRole(user, 'manager', 'supermanager') && user.branch === pass.destinationBranch;
}

// ─── DEST MANAGER: WRITE OFF ITEMS AT THE DESTINATION ────────────────────────
// While a returnable transfer sits at the destination branch, some of it may
// never make the trip back — items get consumed, broken, lost in transit, or
// kept. A manager/supermanager of the destination branch (not the receiver)
// writes those quantities off WITH A REASON, exactly like the source gate's
// closures on the return leg. The originally dispatched quantity is never
// rewritten — the write-off lands in closedQuantity, so every later leg
// (send-back approval, dispatch, return log) caps itself against what is
// genuinely outstanding, and the audit trail keeps what actually went out.
// Status follows the gate's closure rule: everything accounted for →
// 'completed'; otherwise → 'partial_return'. (Write-offs used to end in a
// separate 'closed' status; the closure records keep that story now.)
// Allowed from the moment items are marked in until the send-back is
// APPROVED (returnRequest) — a request still waiting for the manager doesn't
// block it. After approval the items are in the destination
// gate's hands, so nobody at the branch can make items vanish from the
// gate's queue. The gate writes off anything not going back
// when it marks the return out (/return-outward closures). Admin keeps an
// override until the return physically leaves (returnOutwardLog).
router.patch('/:id/close-items', asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });
  if (!canSeePass(pass, req.user))
    return res.status(404).json({ error: 'Gate pass not found' });

  if (!(pass.type === 'outward' && pass.direction === 'internal' && pass.returnable && pass.destinationBranch))
    return res.status(400).json({ error: 'Only returnable branch transfers can have items written off at the destination' });
  if (!pass.receivedLog)
    return res.status(400).json({ error: 'Items have not been marked in at the destination branch yet' });
  if (pass.returnOutwardLog)
    return res.status(400).json({ error: 'Return already marked out at the destination branch; quantities are locked' });
  if (pass.returnRequest && !hasRole(req.user, 'admin'))
    return res.status(400).json({ error: 'Send-back already approved — the items are with the gate now. The gate writes off anything not going back when it marks the return out.' });
  if (!['in_transit', 'partial_return'].includes(pass.status))
    return res.status(400).json({ error: `Cannot write off items in ${pass.status} status` });
  if (!canWriteOffAtDestination(pass, req.user))
    return res.status(403).json({ error: 'Only a manager/supermanager of the destination branch can write off items' });

  const { closures } = req.body;
  if (!Array.isArray(closures) || !closures.length)
    return res.status(400).json({ error: 'Provide at least one item to write off' });

  const writeOff = applyDestinationWriteOffs(pass, closures, req.user.id);
  if (writeOff.error) return res.status(400).json({ error: writeOff.error });

  await savePass(pass);
  await logAudit('CLOSE_ITEMS_DESTINATION', req.user.id, pass.id, {
    passNumber: pass.passNumber,
    status: pass.status,
    closures: writeOff.records,
  });
  res.json(enrichPass(pass, await getRefs()));
}));

// Writes quantities off at the destination branch: validates everything first
// (returning { error } without touching the pass), then applies the
// write-offs, records them, and moves the status by the closure rule. Shared
// by /close-items and the manager's send-back approval (which can lower what
// goes back). Returns { records, fullyAccounted }.
function applyDestinationWriteOffs(pass, closures, userId) {
  const outstanding = li => li.quantity - (li.returnedQuantity || 0) - (li.closedQuantity || 0);

  // Aggregate duplicate indexes so a repeated index can never slip past the
  // outstanding cap.
  const planned = new Map();
  for (const cl of closures) {
    const li = pass.items[cl?.index];
    if (!li) return { error: `No item at index ${cl?.index}` };
    if (!cl.reason?.trim()) return { error: `A reason is required to write off ${li.itemName}` };
    const qty = Number(cl.quantity);
    if (!Number.isFinite(qty) || qty <= 0)
      return { error: `Write-off quantity must be > 0 for "${li.itemName}"` };
    const remain = outstanding(li) - (planned.get(cl.index) || 0);
    if (qty > remain)
      return { error: `Cannot write off ${qty} of ${li.itemName}; only ${remain} outstanding` };
    planned.set(cl.index, (planned.get(cl.index) || 0) + qty);
  }

  const closedAt = new Date().toISOString();
  const records = [];
  for (const cl of closures) {
    const li = pass.items[cl.index];
    const qty = Number(cl.quantity);
    li.closedQuantity = (li.closedQuantity || 0) + qty;
    records.push({ index: cl.index, itemName: li.itemName, quantity: qty, reason: cl.reason.trim() });
  }
  // `at: 'destination'` distinguishes these from the source gate's return-leg
  // closures when the pass history is displayed and printed.
  pass.closures = pass.closures || [];
  pass.closures.push({ closedAt, closedBy: userId, at: 'destination', items: records });

  const fullyAccounted = pass.items.every(li => ((li.returnedQuantity || 0) + (li.closedQuantity || 0)) >= li.quantity);
  // Fully accounted = completed, write-offs included — the closure records
  // (and the "Items Not Coming Back" card) carry the write-off story.
  pass.status = fullyAccounted ? 'completed' : 'partial_return';
  // Nothing left to send back — a request still waiting for approval is moot
  if (fullyAccounted) pass.sendBackRequest = null;
  return { records, fullyAccounted };
}

// Shared guards for the send-back steps: a returnable transfer that has been
// marked in at the destination, still open, not yet approved for return.
// Returns an error message, or null when the pass is in that state.
function sendBackStateError(pass) {
  if (!(pass.type === 'outward' && pass.direction === 'internal' && pass.returnable && pass.destinationBranch))
    return 'Only returnable branch transfers have a send-back approval';
  if (!pass.receivedLog)
    return 'Items have not been marked in at the destination branch yet';
  if (pass.returnRequest)
    return 'Send-back already approved';
  if (!['in_transit', 'partial_return'].includes(pass.status))
    return `Cannot send items back in ${pass.status} status`;
  return null;
}

// ─── SEND-BACK: RECEIVER REQUESTS, MANAGER APPROVES ──────────────────────────
// A returnable transfer sits "with" the receiver at the destination branch.
// When they are done with the items they REQUEST the send-back; the manager of
// the receiving department (or any supermanager of the branch — the only
// approver when the department has no manager) then APPROVES it, which puts
// the pass in the destination Time Office's outgoing queue. One endpoint for
// both: an approver's call approves (with or without a request first), the
// receiver's call files the request.
// The approver can LOWER what goes back while approving: `closures` =
// [{ index, quantity, reason }] are written off first (same rules as
// /close-items — the original quantity stays on record). If that settles
// every item there is nothing left to send and the pass completes.
router.patch('/:id/return-request', asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });
  // Same visibility rule as GET /:id — don't reveal passes outside the branch
  if (!canSeePass(pass, req.user))
    return res.status(404).json({ error: 'Gate pass not found' });

  const stateError = sendBackStateError(pass);
  if (stateError) return res.status(400).json({ error: stateError });

  const now = new Date().toISOString();
  const remarks = req.body?.remarks?.trim() || '';

  if (canApproveSendBack(pass, req.user)) {
    const closures = req.body?.closures;
    if (closures != null && !Array.isArray(closures))
      return res.status(400).json({ error: 'closures must be an array' });
    const writeOff = closures?.length ? applyDestinationWriteOffs(pass, closures, req.user.id) : null;
    if (writeOff?.error) return res.status(400).json({ error: writeOff.error });
    const auditWriteOff = () => writeOff && logAudit('CLOSE_ITEMS_DESTINATION', req.user.id, pass.id, {
      passNumber: pass.passNumber,
      status: pass.status,
      closures: writeOff.records,
    });
    // Everything written off — nothing physically goes back
    if (writeOff?.fullyAccounted) {
      await savePass(pass);
      await auditWriteOff();
      return res.json(enrichPass(pass, await getRefs()));
    }
    pass.returnRequest = {
      requestedAt: now,
      requestedBy: req.user.id,
      remarks,
      // The receiver's request this approval answers (null = approved directly)
      staffRequest: pass.sendBackRequest || null,
    };
    pass.sendBackRequest = null;
    await savePass(pass);
    await auditWriteOff();
    await logAudit('APPROVE_RETURN', req.user.id, pass.id, { passNumber: pass.passNumber });
    return res.json(enrichPass(pass, await getRefs()));
  }

  if (req.user.id !== pass.receivedLog.receiverId)
    return res.status(403).json({ error: 'Only the receiver can request the send-back; the department manager or a supermanager of the branch approves it' });
  if (pass.sendBackRequest)
    return res.status(400).json({ error: 'Send-back already requested — waiting for the manager to approve' });

  pass.sendBackRequest = { requestedAt: now, requestedBy: req.user.id, remarks };
  await savePass(pass);
  await logAudit('REQUEST_RETURN', req.user.id, pass.id, { passNumber: pass.passNumber });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── SEND-BACK: MANAGER REJECTS THE REQUEST ──────────────────────────────────
// The items stay with the receiver; the rejection (with its reason) is kept on
// the pass and the receiver can request again later.
router.patch('/:id/return-request/reject', asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });
  if (!canSeePass(pass, req.user))
    return res.status(404).json({ error: 'Gate pass not found' });

  const stateError = sendBackStateError(pass);
  if (stateError) return res.status(400).json({ error: stateError });
  if (!pass.sendBackRequest)
    return res.status(400).json({ error: 'There is no send-back request to reject' });
  if (!canApproveSendBack(pass, req.user))
    return res.status(403).json({ error: 'Only the department manager or a supermanager of the branch can reject the send-back' });
  const reason = req.body?.reason?.trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to reject the send-back' });

  pass.sendBackRejections = [...(pass.sendBackRejections || []), {
    ...pass.sendBackRequest,
    rejectedAt: new Date().toISOString(),
    rejectedBy: req.user.id,
    reason,
  }];
  pass.sendBackRequest = null;

  await savePass(pass);
  await logAudit('REJECT_RETURN_REQUEST', req.user.id, pass.id, { passNumber: pass.passNumber, reason });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── TIME OFFICE (DESTINATION BRANCH): MARK THE RETURN OUT ───────────────────
// After the send-back is approved, the destination branch's gate
// marks the items physically leaving. The pass then heads back to the source
// branch, whose gate logs the arrival via /log-inward as usual.
// From the approval on the items are in the gate's custody, so the gate
// records what actually leaves:
//   sends    = [{ index, quantity }]         — what goes out now. Whatever is
//              neither sent nor written off stays at the destination; once the
//              source gate logs the arrival, a fresh send-back cycle opens for
//              it. Omitted → everything outstanding goes (older clients).
//   closures = [{ index, quantity, reason }] — written off at the gate (found
//              damaged, missing at hand-over, …), same rules as /close-items.
// At least one item must go out, unless the write-offs settle the pass.
router.patch('/:id/return-outward', requireRole('time_office', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  if (!(pass.type === 'outward' && pass.direction === 'internal' && pass.returnable && pass.destinationBranch))
    return res.status(400).json({ error: 'Only returnable branch transfers have a return dispatch' });
  if (!hasRole(req.user, 'admin') && pass.destinationBranch !== req.user.branch)
    return res.status(403).json({ error: 'Only the destination branch gate can mark this return out' });
  if (!pass.returnRequest)
    return res.status(400).json({ error: 'The send-back has not been approved yet' });
  if (pass.returnOutwardLog)
    return res.status(400).json({ error: 'Return already marked out at the destination branch' });
  if (!['in_transit', 'partial_return'].includes(pass.status))
    return res.status(400).json({ error: `Cannot mark a return out in ${pass.status} status` });

  const { remarks, guardName, sends, closures = [] } = req.body;
  if (!guardName?.trim()) return res.status(400).json({ error: 'Gate host name is required' });
  if ((sends != null && !Array.isArray(sends)) || !Array.isArray(closures))
    return res.status(400).json({ error: 'sends and closures must be arrays' });

  const outstanding = li => li.quantity - (li.returnedQuantity || 0) - (li.closedQuantity || 0);

  // Validate everything first — aggregate duplicate indexes so a repeated
  // index can never slip past the outstanding cap.
  const sendTotals = new Map();
  for (const s of sends ?? pass.items.map((li, index) => ({ index, quantity: outstanding(li) }))) {
    const qty = Number(s?.quantity);
    if (!Number.isFinite(qty) || qty < 0)
      return res.status(400).json({ error: 'Quantities going out must be non-negative numbers' });
    if (qty === 0) continue;
    if (!pass.items[s.index]) return res.status(400).json({ error: `No item at index ${s.index}` });
    sendTotals.set(s.index, (sendTotals.get(s.index) || 0) + qty);
  }
  for (const [index, qty] of sendTotals) {
    const li = pass.items[index];
    if (qty > outstanding(li))
      return res.status(400).json({ error: `Cannot send ${qty} of ${li.itemName}; only ${outstanding(li)} outstanding` });
  }

  const plannedClose = new Map();
  for (const cl of closures) {
    const li = pass.items[cl?.index];
    if (!li) return res.status(400).json({ error: `No item at index ${cl?.index}` });
    if (!cl.reason?.trim()) return res.status(400).json({ error: `A reason is required to write off ${li.itemName}` });
    const qty = Number(cl.quantity);
    if (!Number.isFinite(qty) || qty <= 0)
      return res.status(400).json({ error: `Write-off quantity must be > 0 for "${li.itemName}"` });
    const remain = outstanding(li) - (sendTotals.get(cl.index) || 0) - (plannedClose.get(cl.index) || 0);
    if (qty > remain)
      return res.status(400).json({ error: `Cannot write off ${qty} of ${li.itemName}; only ${remain} left after what is going out` });
    plannedClose.set(cl.index, (plannedClose.get(cl.index) || 0) + qty);
  }

  const settled = pass.items.every((li, i) => outstanding(li) - (plannedClose.get(i) || 0) <= 0);
  if (!sendTotals.size && !(plannedClose.size && settled))
    return res.status(400).json({ error: 'Enter how many of at least one item are going out' });

  const loggedAt = new Date().toISOString();
  const closureRecords = [];
  for (const cl of closures) {
    const li = pass.items[cl.index];
    const qty = Number(cl.quantity);
    li.closedQuantity = (li.closedQuantity || 0) + qty;
    closureRecords.push({ index: cl.index, itemName: li.itemName, quantity: qty, reason: cl.reason.trim() });
  }
  if (closureRecords.length) {
    // `at: 'destination_gate'` — written off by the gate holding the items,
    // as opposed to the receiver ('destination') or the source gate (none)
    pass.closures = pass.closures || [];
    pass.closures.push({ closedAt: loggedAt, closedBy: req.user.id, at: 'destination_gate', items: closureRecords });
    pass.status = settled ? 'completed' : 'partial_return';
  }
  // Written off down to nothing → nothing physically leaves, no dispatch
  if (sendTotals.size) {
    pass.returnOutwardLog = {
      loggedAt,
      loggedBy: req.user.id,
      guardName: guardName.trim(),
      remarks:  remarks?.trim() || '',
      items: [...sendTotals].map(([index, quantity]) => ({ index, itemName: pass.items[index].itemName, quantity })),
    };
  }

  await savePass(pass);
  await logAudit('LOG_RETURN_OUTWARD', req.user.id, pass.id, {
    passNumber: pass.passNumber,
    status: pass.status,
    sent: pass.returnOutwardLog?.items || [],
    closures: closureRecords,
  });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── TIME OFFICE: LOG RETURN (return leg of a returnable outward) ────────────
// Pure inward entries are logged directly via POST /inward and never pass
// through here. Allowed on:
//   type=outward returnable passes in status=in_transit | partial_return
// Effect:
//   all returned  → 'completed'
//   partial       → 'partial_return'
router.patch('/:id/log-inward', requireRole('time_office', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  if (pass.type === 'inward')
    return res.status(400).json({ error: 'Inward entries are logged directly at the gate (POST /inward); nothing further to log' });

  // ── Returnable outward — return leg ────────────────────────────────────────
  if (pass.type === 'outward') {
    if (!pass.returnable)
      return res.status(400).json({ error: 'This outward pass is non-returnable; no inward log needed' });
    // Items come BACK to the branch they left from — only that gate logs the return
    if (!hasRole(req.user, 'admin') && pass.sourceBranch !== req.user.branch)
      return res.status(403).json({ error: 'Only the source branch gate can log this return' });
    if (!['in_transit', 'partial_return'].includes(pass.status))
      return res.status(400).json({ error: 'Pass must be in_transit or partial_return to log a return' });
    // A branch transfer must complete the receive → send-back → dispatch cycle
    // at the destination before its return can arrive here
    if (pass.direction === 'internal' && pass.destinationBranch && !pass.returnOutwardLog)
      return res.status(400).json({ error: 'The destination branch has not marked the return out yet' });

    const { remarks, returns = [], closures = [], guardName } = req.body;
    if (!guardName?.trim()) return res.status(400).json({ error: 'Gate host name is required' });
    if (!Array.isArray(returns) || !Array.isArray(closures))
      return res.status(400).json({ error: 'returns and closures must be arrays' });

    const outstanding = li => li.quantity - (li.returnedQuantity || 0) - (li.closedQuantity || 0);
    // A branch transfer's dispatch records what the destination gate actually
    // sent — only that can arrive now (or be closed as lost on the way); the
    // rest is still at the destination, in its custody, and comes back on a
    // later send-back cycle. Dispatches without a count fall back to
    // everything outstanding.
    const sentNow = pass.returnOutwardLog?.items
      ? new Map(pass.returnOutwardLog.items.map(s => [s.index, s.quantity]))
      : null;
    const arriving = (li, i) => sentNow ? Math.min(sentNow.get(i) || 0, outstanding(li)) : outstanding(li);
    const capLabel = sentNow ? 'sent back' : 'outstanding';

    // returns = [{ index, quantity }] — items that physically came back.
    // Coerce quantities, drop zero rows, and AGGREGATE duplicate indexes so a
    // repeated index can never slip past the outstanding cap.
    const returnTotals = new Map();
    for (const ret of returns) {
      const qty = Number(ret?.quantity);
      if (!Number.isFinite(qty) || qty < 0)
        return res.status(400).json({ error: 'Return quantities must be non-negative numbers' });
      if (qty === 0) continue;
      if (!pass.items[ret.index]) return res.status(400).json({ error: `No item at index ${ret.index}` });
      returnTotals.set(ret.index, (returnTotals.get(ret.index) || 0) + qty);
    }
    for (const [index, qty] of returnTotals) {
      const li = pass.items[index];
      if (qty > arriving(li, index))
        return res.status(400).json({ error: `Cannot return ${qty} of ${li.itemName}; only ${arriving(li, index)} ${capLabel}` });
    }

    // closures = [{ index, quantity?, reason }] — items written off with a
    // reason. Omitting quantity closes everything still arriving. Explicit
    // quantities are validated against what remains AFTER the returns above.
    const plannedClose = new Map();
    const closurePlan = [];
    for (const cl of closures) {
      const li = pass.items[cl.index];
      if (!li) return res.status(400).json({ error: `No item at index ${cl.index}` });
      if (!cl.reason?.trim()) return res.status(400).json({ error: `A reason is required to close ${li.itemName}` });
      const remainAfterReturns = arriving(li, cl.index) - (returnTotals.get(cl.index) || 0) - (plannedClose.get(cl.index) || 0);
      let qty = remainAfterReturns;
      if (cl.quantity != null) {
        qty = Number(cl.quantity);
        if (!Number.isFinite(qty) || qty < 0)
          return res.status(400).json({ error: 'Closure quantities must be non-negative numbers' });
        if (qty > remainAfterReturns)
          return res.status(400).json({ error: `Cannot close ${qty} of ${li.itemName}; only ${remainAfterReturns} ${capLabel} after returns` });
      }
      plannedClose.set(cl.index, (plannedClose.get(cl.index) || 0) + qty);
      closurePlan.push({ index: cl.index, quantity: qty, reason: cl.reason.trim() });
    }

    const anyEffectiveClosure = [...plannedClose.values()].some(q => q > 0);
    if (!returnTotals.size && !anyEffectiveClosure)
      return res.status(400).json({ error: 'Provide at least one returned or closed quantity' });

    // Everything validated — now apply. Returns first, then closures.
    for (const [index, qty] of returnTotals) {
      pass.items[index].returnedQuantity = (pass.items[index].returnedQuantity || 0) + qty;
    }
    const loggedAt = new Date().toISOString();
    const closureRecords = [];
    for (const cl of closurePlan) {
      if (cl.quantity <= 0) continue;
      const li = pass.items[cl.index];
      li.closedQuantity = (li.closedQuantity || 0) + cl.quantity;
      closureRecords.push({ index: cl.index, itemName: li.itemName, quantity: cl.quantity, reason: cl.reason });
    }

    // Record closures separately for observability (who closed what, why, when)
    if (closureRecords.length) {
      pass.closures = pass.closures || [];
      pass.closures.push({ closedAt: loggedAt, closedBy: req.user.id, items: closureRecords });
    }

    const fullyAccounted = pass.items.every(li => ((li.returnedQuantity || 0) + (li.closedQuantity || 0)) >= li.quantity);
    // Fully accounted = completed, whether items came back or were written
    // off — the closure records carry the write-off story.
    pass.status = fullyAccounted ? 'completed' : 'partial_return';

    // Only stamp the inward log when something physically returned
    if (returnTotals.size) {
      pass.inwardLog = {
        loggedAt,
        loggedBy: req.user.id,
        guardName: guardName.trim(),
        remarks:  remarks?.trim() || '',
      };
      if (!pass.earlyReturn && pass.expectedReturnDate && new Date(loggedAt) < new Date(pass.expectedReturnDate)) {
        pass.earlyReturn = true;
      }
    }

    // A branch transfer that came back only partially starts a fresh send-back
    // cycle: the remaining items are still at the destination, so the receiver
    // must approve again and the destination gate must dispatch again. The
    // finished cycle is archived on the pass for the record.
    if (!fullyAccounted && pass.direction === 'internal' && pass.destinationBranch && pass.returnOutwardLog) {
      pass.returnCycles = pass.returnCycles || [];
      pass.returnCycles.push({ request: pass.returnRequest, dispatch: pass.returnOutwardLog, arrivedAt: loggedAt });
      pass.returnRequest = null;
      pass.returnOutwardLog = null;
    }

    await savePass(pass);
    await logAudit('LOG_INWARD', req.user.id, pass.id, {
      passNumber: pass.passNumber,
      type:       'return_leg',
      status:     pass.status,
      returns:    [...returnTotals].map(([index, quantity]) => ({ index, quantity })),
      closures:   closureRecords,
    });
    return res.json(enrichPass(pass, await getRefs()));
  }

  return res.status(400).json({ error: 'Cannot log inward for this pass type/status' });
}));

// ─── APPROVER: EXTEND THE DUE DATE OF A RETURNABLE PASS ─────────────────────
// Items out on a returnable pass sometimes need longer than planned (a repair
// runs over, the other branch keeps them for another event). The manager who
// APPROVED the pass — who signed off on the items leaving — pushes the Return
// By date out. Every extension is kept on the pass as { from, to, extendedBy,
// extendedAt, reason }, so the detail view and the printed pass show the
// previous date next to the new one; expectedReturnDate always holds the
// current date, so lateness, alerts and early-return all follow it.
// Allowed only while items are still out (in_transit / partial_return with
// something outstanding) — before they leave, the date is simply edited via
// /revise. Authority: the approver (or admin); if the approver can no longer
// act for the source branch, any manager/supermanager there takes over —
// the same fallback as a routed approval.
router.patch('/:id/extend-due-date', requireRole('manager', 'supermanager', 'admin'), asyncHandler(async (req, res) => {
  const pass = await dbc('gatePasses').findOne({ id: req.params.id }, NO_ID);
  if (!pass) return res.status(404).json({ error: 'Gate pass not found' });

  // Authorization first, so state details never leak to the wrong branch
  if (!hasRole(req.user, 'admin')) {
    if (pass.sourceBranch !== req.user.branch)
      return res.status(403).json({ error: 'Only the source branch can extend this pass' });
    if (pass.approvedBy !== req.user.id) {
      const approver = pass.approvedBy ? await dbc('users').findOne({ id: pass.approvedBy }, NO_ID) : null;
      if (canActForSource(approver, pass))
        return res.status(403).json({ error: `Only ${approver.name}, who approved this pass, can extend its due date` });
    }
  }

  if (!(pass.type === 'outward' && pass.returnable))
    return res.status(400).json({ error: 'Only returnable outward passes have a due date to extend' });
  if (!['in_transit', 'partial_return'].includes(pass.status) || outstandingQty(pass) <= 0)
    return res.status(400).json({ error: 'The due date can only be extended while items are still out' });

  const { expectedReturnDate, reason } = req.body || {};
  const next = new Date(expectedReturnDate);
  if (!expectedReturnDate || isNaN(next.getTime()))
    return res.status(400).json({ error: 'Pick the new Return By date' });
  if (next <= new Date())
    return res.status(400).json({ error: 'The new Return By date must be in the future' });
  if (pass.expectedReturnDate && next <= new Date(pass.expectedReturnDate))
    return res.status(400).json({ error: 'The new Return By date must be later than the current one' });

  const extension = {
    from: pass.expectedReturnDate || null,
    to:   String(expectedReturnDate),
    extendedBy: req.user.id,
    extendedAt: new Date().toISOString(),
    reason: typeof reason === 'string' ? reason.trim() : '',
  };
  pass.dueDateExtensions = [...(pass.dueDateExtensions || []), extension];
  pass.expectedReturnDate = extension.to;

  await savePass(pass);
  await logAudit('EXTEND_DUE_DATE', req.user.id, pass.id, {
    passNumber: pass.passNumber,
    from:   extension.from,
    to:     extension.to,
    reason: extension.reason,
  });
  res.json(enrichPass(pass, await getRefs()));
}));

// ─── STATS ────────────────────────────────────────────────────────────────────
// Fetched on every page change (nav badges), so it never loads whole passes:
// status/type totals are counted by MongoDB, and the action counts run over the
// user's OPEN passes only, with just the fields they read (computeStats in
// lib/passRules.js — every action count only matches open statuses anyway).
router.get('/meta/stats', asyncHandler(async (req, res) => {
  const scope = scopeFilter(req.user);
  const [groups, openPasses] = await Promise.all([
    dbc('gatePasses').aggregate([
      { $match: scope },
      { $group: { _id: { status: '$status', type: '$type' }, n: { $sum: 1 } } },
    ]).toArray(),
    dbc('gatePasses')
      .find(withScope(scope, { status: { $in: OPEN_STATUSES } }), { projection: STATS_PROJECTION })
      .toArray(),
  ]);
  const counts = groups.map(g => ({ status: g._id.status, type: g._id.type, n: g.n }));
  res.json(computeStats(req.user, openPasses, counts));
}));

// ─── DISPLAY STATUS ───────────────────────────────────────────────────────────
// The stored status stays coarse (it drives filters and transitions); this
// derives the precise lifecycle STAGE every screen shows, so a pass sitting
// with a receiver at the destination branch never reads as just "in transit".
// Decision table (outward passes; inward passes are born completed):
//   pending/approved/rejected/completed → as stored ('closed' → completed)
//   in_transit, external                       → items_out        (out with a person/vendor)
//   in_transit, transfer, not received         → in_transit       (between branches)
//   in_transit, transfer, received, no request → at_destination   (with the receiver)
//   in_transit, transfer, send-back requested  → return_requested (waiting for the manager)
//   in_transit, transfer, send-back approved   → return_approved  (waiting for dest gate)
//   in_transit, transfer, return dispatched    → returning        (heading back to source)
//   partial_return                             → partial_return   (some items back at source)
export function displayStatusOf(pass) {
  // 'closed' was merged into 'completed'; rows stored before the merge
  // normalize here so every screen and filter treats them identically.
  if (pass.status === 'closed') return 'completed';
  if (pass.type !== 'outward' || pass.status !== 'in_transit') return pass.status;
  const isTransfer = pass.direction === 'internal' && pass.destinationBranch;
  if (!isTransfer) return 'items_out';
  if (!pass.receivedLog) return 'in_transit';
  if (pass.returnOutwardLog) return 'returning';
  if (pass.returnRequest) return 'return_approved';
  if (pass.sendBackRequest) return 'return_requested';
  return 'at_destination';
}

// ─── ENRICH ───────────────────────────────────────────────────────────────────
// `refs` = { users, branches, departments } pre-fetched via getRefs().
function enrichPass(pass, refs) {
  const u  = id => id ? (refs.userById.get(id)   || null) : null;
  const b  = id => id ? (refs.branchById.get(id) || null) : null;
  const d  = id => id ? (refs.deptById.get(id)   || null) : null;

  const createdByUser   = u(pass.createdBy);
  const approvedByUser  = u(pass.approvedBy);
  const approverUser    = u(pass.approverId);
  const editedByUser    = u(pass.editedBy);
  const receiverUser    = u(pass.receiverId);
  const outwardLogUser  = u(pass.outwardLog?.loggedBy);
  const inwardLogUser   = u(pass.inwardLog?.loggedBy);
  const receivedLogUser = u(pass.receivedLog?.loggedBy);
  const transferReceiver   = u(pass.receivedLog?.receiverId);
  const transferDept       = d(pass.receivedLog?.departmentId);
  const returnRequestUser  = u(pass.returnRequest?.requestedBy);
  const staffRequestUser   = u(pass.returnRequest?.staffRequest?.requestedBy);
  const sendBackReqUser    = u(pass.sendBackRequest?.requestedBy);
  const returnOutwardUser  = u(pass.returnOutwardLog?.loggedBy);
  const gateLockedUser     = u(pass.gateLock?.lockedBy);
  const gateUnlockedUser   = u(pass.gateLock?.unlockedBy);
  const gateRejectUser     = u(pass.gateRejection?.rejectedBy);
  const sourceBranchObj = b(pass.sourceBranch);
  const destBranchObj   = b(pass.destinationBranch);
  const deptObj         = d(pass.departmentId || createdByUser?.departmentId);

  const now = new Date();
  // Late only while something is GENUINELY still out: completed/closed passes
  // are excluded by status, and the outstanding check covers rows whose stored
  // status lags behind fully-accounted items (legacy/backfilled data).
  const isOverdue = pass.returnable &&
    pass.type === 'outward' &&
    ['in_transit', 'partial_return'].includes(pass.status) &&
    pass.expectedReturnDate &&
    new Date(pass.expectedReturnDate) < now &&
    outstandingQty(pass) > 0;

  // Edited AFTER it was approved — such a pass bubbles to the top of the gate
  // queue with an "Edited" chip so Time Office sees the corrected version.
  const revisedAfterApproval = !!(pass.editedAt && pass.approvedAt &&
    new Date(pass.editedAt) > new Date(pass.approvedAt));
  // Unlocked (sent back) by the gate and not corrected since — the manager's
  // to-do flag; it clears itself the moment they save an edit.
  const sentBack = !!(pass.gateLock && !pass.gateLock.locked && pass.gateLock.unlockedAt &&
    pass.status === 'approved' && !pass.outwardLog &&
    (!pass.editedAt || new Date(pass.editedAt) < new Date(pass.gateLock.unlockedAt)));

  // Who a send-back waits on, by name: the receiving department's manager(s)
  // at the destination branch, or — when that department has none — the
  // branch's supermanagers (who can always approve as a backup anyway).
  let sendBackApprovers = [];
  if (pass.returnable && pass.direction === 'internal' && pass.destinationBranch &&
      pass.receivedLog && !pass.returnRequest) {
    const atDest = refs.users.filter(x => x.active !== false && x.branch === pass.destinationBranch);
    const deptManagers = pass.receivedLog.departmentId
      ? atDest.filter(x => hasRole(x, 'manager') && x.departmentId === pass.receivedLog.departmentId)
      : [];
    sendBackApprovers = (deptManagers.length ? deptManagers : atDest.filter(x => hasRole(x, 'supermanager')))
      .map(x => ({ id: x.id, name: x.name }));
  }

  return {
    ...pass,
    createdByUser:        createdByUser  ? { id: createdByUser.id,  name: createdByUser.name,  role: createdByUser.role  } : null,
    approvedByUser:       approvedByUser ? { id: approvedByUser.id, name: approvedByUser.name, role: approvedByUser.role } : null,
    approverUser:         approverUser   ? { id: approverUser.id,   name: approverUser.name,   role: approverUser.role   } : null,
    receiverUser:         receiverUser   ? { id: receiverUser.id,   name: receiverUser.name,   role: receiverUser.role   } : null,
    editedByUser:         editedByUser   ? { id: editedByUser.id,   name: editedByUser.name,   role: editedByUser.role   } : null,
    outwardLog:  pass.outwardLog  ? { ...pass.outwardLog,  loggedByUser: outwardLogUser  ? { id: outwardLogUser.id,  name: outwardLogUser.name  } : null } : null,
    inwardLog:   pass.inwardLog   ? { ...pass.inwardLog,   loggedByUser: inwardLogUser   ? { id: inwardLogUser.id,   name: inwardLogUser.name   } : null } : null,
    receivedLog: pass.receivedLog ? {
      ...pass.receivedLog,
      loggedByUser:   receivedLogUser  ? { id: receivedLogUser.id,  name: receivedLogUser.name  } : null,
      receiverUser:   transferReceiver ? { id: transferReceiver.id, name: transferReceiver.name } : null,
      departmentName: transferDept?.name || null,
    } : null,
    returnRequest: pass.returnRequest ? {
      ...pass.returnRequest,
      requestedByUser: returnRequestUser ? { id: returnRequestUser.id, name: returnRequestUser.name } : null,
      staffRequest: pass.returnRequest.staffRequest ? {
        ...pass.returnRequest.staffRequest,
        requestedByUser: staffRequestUser ? { id: staffRequestUser.id, name: staffRequestUser.name } : null,
      } : null,
    } : null,
    sendBackRequest: pass.sendBackRequest ? {
      ...pass.sendBackRequest,
      requestedByUser: sendBackReqUser ? { id: sendBackReqUser.id, name: sendBackReqUser.name } : null,
    } : null,
    sendBackRejections: Array.isArray(pass.sendBackRejections)
      ? pass.sendBackRejections.map(r => {
          const ru = u(r.requestedBy), xu = u(r.rejectedBy);
          return {
            ...r,
            requestedByUser: ru ? { id: ru.id, name: ru.name } : null,
            rejectedByUser:  xu ? { id: xu.id, name: xu.name } : null,
          };
        })
      : [],
    sendBackApprovers,
    returnOutwardLog: pass.returnOutwardLog ? {
      ...pass.returnOutwardLog,
      loggedByUser: returnOutwardUser ? { id: returnOutwardUser.id, name: returnOutwardUser.name } : null,
    } : null,
    gateLock: pass.gateLock ? {
      ...pass.gateLock,
      lockedByUser:   gateLockedUser   ? { id: gateLockedUser.id,   name: gateLockedUser.name   } : null,
      unlockedByUser: gateUnlockedUser ? { id: gateUnlockedUser.id, name: gateUnlockedUser.name } : null,
    } : null,
    gateRejection: pass.gateRejection ? {
      ...pass.gateRejection,
      rejectedByUser: gateRejectUser ? { id: gateRejectUser.id, name: gateRejectUser.name } : null,
    } : null,
    closures: Array.isArray(pass.closures)
      ? pass.closures.map(c => { const cu = u(c.closedBy); return { ...c, closedByUser: cu ? { id: cu.id, name: cu.name } : null }; })
      : [],
    quantityAdjustments: Array.isArray(pass.quantityAdjustments)
      ? pass.quantityAdjustments.map(qa => { const au = u(qa.adjustedBy); return { ...qa, adjustedByUser: au ? { id: au.id, name: au.name } : null }; })
      : [],
    dueDateExtensions: Array.isArray(pass.dueDateExtensions)
      ? pass.dueDateExtensions.map(x => { const xu = u(x.extendedBy); return { ...x, extendedByUser: xu ? { id: xu.id, name: xu.name } : null }; })
      : [],
    // When the approver can no longer act for the source branch, extending
    // the due date falls to any manager/supermanager there (/extend-due-date)
    approvedByCanAct: canActForSource(approvedByUser, pass),
    sourceBranchName:     sourceBranchObj?.name || null,
    destinationBranchName: destBranchObj?.name  || null,
    departmentName: deptObj?.name || null,
    displayStatus: displayStatusOf(pass),
    isOverdue,
    revisedAfterApproval,
    sentBack,
  };
}

export default router;
