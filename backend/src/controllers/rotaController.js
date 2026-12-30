const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const archiver = require('archiver');
require('../utils/pdfkitFontPatch'); // Must be before PDFDocument — patches font resolution for Vercel
const PDFDocument = require('pdfkit');
const Employee = require('../models/Employee');
const Shop = require('../models/Shop');
const ShopSchedule = require('../models/ShopSchedule');
const WeeklyRota = require('../models/WeeklyRota');
const RotaAvailability = require('../models/RotaAvailability');
const RotaAssignmentClaim = require('../models/RotaAssignmentClaim');
const { logAction } = require('../utils/audit');
const {
  getWeek, dateInWeek, minutes, validateIntervals, validatePayload, isDateKey,
  findDuplicateEmployeeDates, getEmployeeDayAssignments, createAiRosterContext, resolveAiAssignments
} = require('../utils/rota');
const { getDayOfWeekUK, getDefaultShiftTimesForDate } = require('../utils/calc');

function formatTime12Hour(value) {
  if (!value) return '';
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim());
  if (!match) return value || '';

  let hours = Number(match[1]);
  const minutes = match[2];
  if (hours > 23 || Number(minutes) > 59) return value;

  // Retail day shifts (shop open 9 AM - 7 PM): hours 1..7 are PM (13:00 - 19:59)
  if (hours >= 1 && hours <= 7) {
    hours += 12;
  }

  const period = hours >= 12 ? 'PM' : 'AM';
  const displayHours = hours % 12 || 12;
  return `${displayHours}:${minutes} ${period}`;
}

function getShopShiftTimes(shopId, dateKey, allShopSchedules, employeeName = '') {
  const d = new Date(`${dateKey}T12:00:00Z`);
  const dayOfWeek = getDayOfWeekUK(d);
  const isArsalan = typeof employeeName === 'string' && /ars[al]*an/i.test(employeeName);

  let sched = null;
  if (shopId && Array.isArray(allShopSchedules)) {
    sched = allShopSchedules.find(s => s.shop && String(s.shop) === String(shopId) && s.dayOfWeek === dayOfWeek && s.isActive !== false);
    if (!sched) {
      sched = allShopSchedules.find(s => !s.shop && s.dayOfWeek === dayOfWeek && s.isActive !== false);
    }
  }

  const fallback = getDefaultShiftTimesForDate(d, '', employeeName);

  if (isArsalan) {
    return {
      startTime: fallback.shiftStart,
      endTime: sched && sched.closingTime ? sched.closingTime : fallback.shiftEnd
    };
  }

  if (sched && sched.openingTime && sched.closingTime) {
    return {
      startTime: sched.openingTime,
      endTime: sched.closingTime
    };
  }

  return {
    startTime: fallback.shiftStart,
    endTime: fallback.shiftEnd
  };
}

class RotaError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function id(value) {
  return String(value?._id || value || '');
}

function getActualShopId(assignment) {
  const homeShopId = id(assignment.homeShopId || assignment.shopId);
  const shopId = id(assignment.shopId);
  return assignment.status === 'LOANED' || homeShopId !== shopId ? shopId : homeShopId;
}

function plain(value) {
  return value && typeof value.toObject === 'function' ? value.toObject() : value;
}

function cleanRota(rota) {
  if (!rota) return null;
  return plain(rota);
}

function checkObjectId(value, label) {
  if (!mongoose.isValidObjectId(value)) throw new RotaError(400, `${label} must be a valid ID.`);
}

async function buildValidation(rota, source) {
  const errors = [];
  const warnings = [];
  const week = getWeek(rota.weekStart);
  const assignments = source.assignments || [];
  const targets = source.staffingTargets || [];

  if (!assignments.length) errors.push('Add at least one assignment before publishing this weekly rota.');
  assignments.forEach((assignment, index) => {
    if (!dateInWeek(assignment.dateKey, week.weekStart)) errors.push(`Assignment ${index + 1} is outside the rota week.`);
  });
  targets.forEach((target, index) => {
    if (!dateInWeek(target.dateKey, week.weekStart)) errors.push(`Staffing target ${index + 1} is outside the rota week.`);
  });

  const duplicateAssignments = findDuplicateEmployeeDates(assignments);

  const employeeIds = [...new Set(assignments.map(a => id(a.employeeId)))];
  const shopIds = [...new Set([...assignments.map(a => id(a.shopId)), ...targets.map(t => id(t.shopId))])];
  const [employees, shops, availability, schedules] = await Promise.all([
    employeeIds.length ? Employee.find({ _id: { $in: employeeIds } }).select('name employeeId employmentStatus') : [],
    shopIds.length ? Shop.find({ _id: { $in: shopIds } }).select('name code status isActive') : [],
    employeeIds.length ? RotaAvailability.find({ employeeId: { $in: employeeIds }, dateKey: { $gte: week.weekStart, $lte: week.weekEnd } }) : [],
    ShopSchedule.find({ $or: [{ shop: { $in: shopIds } }, { shop: null }] })
  ]);
  const employeeMap = new Map(employees.map(item => [id(item), item]));
  const shopMap = new Map(shops.map(item => [id(item), item]));
  const availabilityMap = new Map(availability.map(item => [`${id(item.employeeId)}:${item.dateKey}`, item]));
  const scheduleMap = new Map();
  for (const schedule of schedules) {
    const key = `${id(schedule.shop)}:${schedule.dayOfWeek}`;
    if (!scheduleMap.has(key) || schedule.shop) scheduleMap.set(key, schedule);
  }
  for (const duplicate of duplicateAssignments) {
    const employeeName = employeeMap.get(duplicate.employeeId)?.name || 'This employee';
    const shopNames = duplicate.shopIds
      .map(shopId => shopMap.get(shopId)?.name || 'an unknown shop');
    errors.push(
      `${employeeName} has conflicting assignments on ${duplicate.dateKey}${shopNames.length ? ` at ${shopNames.join(' and ')}` : ''}. Keep only one working shop for that day.`
    );
  }

  for (const assignment of assignments) {
    const employee = employeeMap.get(id(assignment.employeeId));
    const shop = shopMap.get(id(assignment.shopId));
    const label = `${employee?.name || id(assignment.employeeId)} on ${assignment.dateKey}`;
    if (!employee) errors.push(`${label}: employee not found.`);
    else if (employee.employmentStatus !== 'Active') errors.push(`${label}: employee is not active.`);
    if (!shop) errors.push(`${label}: shop not found.`);
    else if (shop.status !== 'Active' || !shop.isActive) errors.push(`${label}: shop is not active.`);

    const availabilityRecord = availabilityMap.get(`${id(assignment.employeeId)}:${assignment.dateKey}`);
    if (availabilityRecord && availabilityRecord.status === 'UNAVAILABLE') {
      warnings.push(`${label}: employee is marked unavailable.`);
    } else if (availabilityRecord && availabilityRecord.intervals.length) {
      const start = minutes(assignment.startTime);
      const end = minutes(assignment.endTime);
      const covered = availabilityRecord.intervals.some(interval =>
        start >= minutes(interval.startTime) && end <= minutes(interval.endTime));
      if (!covered) warnings.push(`${label}: shift is outside employee's preferred availability window.`);
    }

    if (shop && dateInWeek(assignment.dateKey, week.weekStart)) {
      const day = new Date(`${assignment.dateKey}T00:00:00.000Z`).getUTCDay();
      const schedule = scheduleMap.get(`${id(shop._id)}:${day}`) || scheduleMap.get(`:${day}`);
      if (!schedule || !schedule.isActive) {
        warnings.push(`${label}: no standard shop schedule on file.`);
      } else {
        const opening = minutes(schedule.openingTime);
        const closing = minutes(schedule.closingTime);
        if (opening !== null && closing !== null && (minutes(assignment.startTime) < opening || minutes(assignment.endTime) > closing)) {
          warnings.push(`${label}: shift is outside standard shop hours (${schedule.openingTime}-${schedule.closingTime}).`);
        }
      }
    }
  }

  for (const target of targets) {
    const shop = shopMap.get(id(target.shopId));
    if (!shop) errors.push(`Staffing target for ${target.dateKey}: shop not found.`);
    else if (shop.status !== 'Active' || !shop.isActive) errors.push(`Staffing target for ${target.dateKey}: shop is not active.`);
    if (dateInWeek(target.dateKey, week.weekStart)) {
      const count = assignments.filter(a => id(a.shopId) === id(target.shopId) && a.dateKey === target.dateKey).length;
      if (count < target.targetWorkers) warnings.push(`${target.dateKey}: ${shop?.name || 'Shop'} is below its target by ${target.targetWorkers - count} worker(s).`);
      if (count > target.targetWorkers) warnings.push(`${target.dateKey}: ${shop?.name || 'Shop'} is above its target by ${count - target.targetWorkers} worker(s).`);
    }
  }

  if (employeeIds.length) {
    const claims = await RotaAssignmentClaim.find({
      employeeId: { $in: employeeIds },
      dateKey: { $gte: week.weekStart, $lte: week.weekEnd },
      rotaId: { $ne: rota._id }
    }).select('employeeId dateKey');
    const claimSet = new Set(claims.map(claim => `${id(claim.employeeId)}:${claim.dateKey}`));
    for (const assignment of assignments) {
      if (claimSet.has(`${id(assignment.employeeId)}:${assignment.dateKey}`)) {
        errors.push(`${assignment.dateKey}: employee already has a published shift in another rota.`);
      }
    }
  }
  return { valid: errors.length === 0, errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

async function getOrCreateRota(week) {
  let rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
  if (!rota) {
    try {
      rota = await WeeklyRota.create({ ...week });
    } catch (error) {
      if (error.code !== 11000) throw error;
      rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
    }
  }
  return rota;
}

async function getWeekData(weekStart) {
  const week = getWeek(weekStart);
  const [rota, employees, shops, availability, allSchedules] = await Promise.all([
    WeeklyRota.findOne({ weekStart }).lean(),
    Employee.find({}).select('name employeeId employmentStatus assignedShop').sort({ name: 1 }).lean(),
    Shop.find({ status: 'Active', isActive: true }).select('name code').sort({ name: 1 }).lean(),
    RotaAvailability.find({ dateKey: { $gte: week.weekStart, $lte: week.weekEnd } }).sort({ dateKey: 1 }).lean(),
    ShopSchedule.find({}).lean()
  ]);
  const activeShopIdSet = new Set(shops.map(s => String(s._id)));
  const schedules = allSchedules.filter(s => !s.shop || activeShopIdSet.has(String(s.shop)));

  // ── Server-side cross-shop display pre-computation ──────────────────────
  // Builds displayText for every assignment so the frontend just reads it —
  // no complex client-side lookup that can break with browser caching.
  if (rota && rota.assignments && rota.assignments.length) {
    const shopById = {};
    shops.forEach(s => { shopById[String(s._id)] = s.name; });

    // Step 1: empDateMap[empId:dateKey] = shop ID where worker physically is
    const empDateMap = {};
    rota.assignments.forEach(a => {
      const eId = String(a.employeeId);
      const dk  = String(a.dateKey).slice(0, 10);
      const hId = id(a.homeShopId || a.shopId);
      const sId = id(a.shopId);
      const key = `${eId}:${dk}`;
      if (a.status === 'OFF') {
        if (!empDateMap[key]) empDateMap[key] = null; // null = absent
      } else {
        const physicalShopId = a.status === 'LOANED' || hId !== sId ? sId : hId;
        if (!empDateMap[key]) empDateMap[key] = physicalShopId; // first non-OFF wins
      }
    });

    // Step 2: enrich each assignment with displayText + displayStatus
    rota.assignments = rota.assignments.map(a => {
      const hId = id(a.homeShopId || a.shopId);
      const sId = id(a.shopId);
      let targetShopName = shopById[sId] || '';
      let displayText, displayStatus;
      if (a.status === 'OFF') {
        const workingShopId = empDateMap[`${id(a.employeeId)}:${String(a.dateKey).slice(0, 10)}`];
        if (workingShopId && workingShopId !== hId) {
          targetShopName = shopById[workingShopId] || '';
          displayText = targetShopName || 'Other Shop';
          displayStatus = 'LOANED';
        } else {
          displayText = 'OFF';
          displayStatus = 'OFF';
        }
      } else if (a.status === 'LOANED') {
        displayText = targetShopName || 'Transferred'; displayStatus = 'LOANED';
      } else if (a.status === 'CUSTOM') {
        displayText = a.note || 'Available'; displayStatus = 'CUSTOM';
      } else {
        displayText = 'Available'; displayStatus = 'AVAILABLE';
      }
      return { ...a, displayText, displayStatus, targetShopName };
    });

    // Step 3: crossShopMap[shopId:empId:dateKey] — what to show in a shop's cell
    // for a worker who is listed in that shop's roster but has no direct assignment there.
    const crossShopMap = {};
    const assignedKeys = new Set(
      rota.assignments.map(a =>
        `${String(a.homeShopId || a.shopId)}:${String(a.employeeId)}:${String(a.dateKey).slice(0,10)}`
      )
    );
    shops.forEach(shop => {
      const sId = String(shop._id);
      rota.assignments.forEach(a => {
        const hId = String(a.homeShopId || a.shopId);
        if (hId === sId) return; // this IS the home shop, skip
        const eId = String(a.employeeId);
        const dk  = String(a.dateKey).slice(0, 10);
        const crossKey = `${sId}:${eId}:${dk}`;
        // Only add if this shop has NO direct assignment for this worker on this day
        if (!assignedKeys.has(crossKey) && !crossShopMap[crossKey]) {
          const where = empDateMap[`${eId}:${dk}`];
          if (where === null || where === undefined) {
            crossShopMap[crossKey] = { displayText: 'OFF', displayStatus: 'OFF' };
          } else {
            crossShopMap[crossKey] = { displayText: shopById[where] || 'Other Shop', displayStatus: 'LOANED' };
          }
        }
      });
    });
    rota.crossShopMap = crossShopMap;
  }

  return { success: true, weekStart: week.weekStart, weekEnd: week.weekEnd, rota, employees, shops, availability, schedules };
}

async function persistDraft(req, res, input, generationMethod = input.generationMethod) {
  const week = getWeek(req.params.weekStart);
  const structuralError = validatePayload(input.assignments, input.staffingTargets, generationMethod);
  if (structuralError) throw new RotaError(400, structuralError);
  if (input.assignments.some(a => !dateInWeek(a.dateKey, week.weekStart)) ||
      (input.staffingTargets || []).some(t => !dateInWeek(t.dateKey, week.weekStart))) {
    throw new RotaError(400, 'All assignments and staffing targets must fall within the selected Monday-Sunday week.');
  }
  input.assignments.forEach(a => {
    checkObjectId(a.employeeId, 'employeeId');
    checkObjectId(a.shopId, 'shopId');
  });
  (input.staffingTargets || []).forEach(t => checkObjectId(t.shopId, 'shopId'));

  let rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
  if (rota?.status === 'ARCHIVED') throw new RotaError(409, 'This rota has been archived and can no longer be edited.');
  if (rota?.status === 'PUBLISHED' && input.revisePublished !== true) {
    throw new RotaError(409, 'This rota is published. Confirm a revision before changing it.');
  }
  for (const locked of (rota?.assignments || []).filter(a => a.locked)) {
    const retained = input.assignments.find(a => id(a.employeeId) === id(locked.employeeId) && a.dateKey === locked.dateKey);
    if (!retained || id(retained.shopId) !== id(locked.shopId) ||
        retained.startTime !== locked.startTime || retained.endTime !== locked.endTime || !retained.locked) {
      throw new RotaError(409, `Locked shift for ${locked.dateKey} cannot be changed or removed.`);
    }
  }
  const validationTarget = rota || { _id: new mongoose.Types.ObjectId(), weekStart: week.weekStart };
  const validation = await buildValidation(validationTarget, input);
  const errors = validation.errors.filter(error =>
    !(input.assignments.length === 0 && error === 'Add at least one assignment before publishing this weekly rota.')
  );
  if (errors.length) {
    throw new RotaError(422, `Rota draft contains invalid assignments:\n${errors.map(error => `• ${error}`).join('\n')}`, {
      errors,
      validation: { ...validation, errors }
    });
  }
  rota ||= await getOrCreateRota(week);
  // Key includes homeShopId so multi-shop workers (in multiple rosters) don't
  // collide — each shop's view of a worker on a given day is kept separately.
  const makeKey = a => `${id(a.homeShopId || a.shopId)}:${id(a.employeeId)}:${a.dateKey}`;
  const previousByDay = new Map(rota.assignments.map(a => [makeKey(a), a]));
  const nextByDay = new Map(input.assignments.map(a => [makeKey(a), a]));
  const allShopSchedules = await ShopSchedule.find({ isActive: true }).lean();
  rota.assignments = input.assignments.map(assignment => {
    const previous = previousByDay.get(makeKey(assignment));
    const targetShopId = getActualShopId(assignment);
    const empName = assignment.employeeName || assignment.employee?.name || '';
    const definedTimes = getShopShiftTimes(targetShopId, assignment.dateKey, allShopSchedules, empName);
    let startTime = assignment.startTime;
    let endTime = assignment.endTime;
    if (assignment.status !== 'CUSTOM' || (startTime === '09:00' && endTime === '17:00') || !startTime || !endTime) {
      startTime = definedTimes.startTime;
      endTime = definedTimes.endTime;
    }
    const scheduledHours = (minutes(endTime) - minutes(startTime)) / 60;
    return {
      ...assignment,
      startTime,
      endTime,
      scheduledHours: Math.max(0, scheduledHours),
      status: assignment.status || 'AVAILABLE',
      note: String(assignment.note || ''),
      homeShopId: assignment.homeShopId || null,
      ...(previous?._id ? { _id: previous._id } : {}),
      createdBy: previous?.createdBy || req.user._id,
      updatedBy: req.user._id
    };
  });
  if (Array.isArray(input.shopRoster)) {
    rota.shopRoster = input.shopRoster;
  }
  rota.staffingTargets = input.staffingTargets || [];
  rota.generationMethod = generationMethod;
  rota.instructionText = String(input.instructionText || '').slice(0, 5000);
  rota.status = 'DRAFT';
  rota.validation = validation;
  rota.updatedBy = req.user._id;
  if (!rota.createdBy) rota.createdBy = req.user._id;
  await rota.save();
  for (const key of new Set([...previousByDay.keys(), ...nextByDay.keys()])) {
    const previous = previousByDay.get(key);
    const next = nextByDay.get(key);
    let action;
    let description;
    if (!previous && next) {
      action = 'ROTA_ASSIGNMENT_ADDED';
      description = `Added assignment ${key} at shop ${id(next.shopId)} (${next.startTime}-${next.endTime}).`;
    } else if (previous && !next) {
      action = 'ROTA_ASSIGNMENT_REMOVED';
      description = `Removed assignment ${key} from shop ${id(previous.shopId)}.`;
    } else if (previous && next && (
      id(previous.shopId) !== id(next.shopId) ||
      previous.startTime !== next.startTime ||
      previous.endTime !== next.endTime
    )) {
      action = 'ROTA_ASSIGNMENT_CHANGED';
      description = `Changed assignment ${key} to shop ${id(next.shopId)} (${next.startTime}-${next.endTime}).`;
    }
    if (action) {
      await logAction({
        user: req.user,
        action,
        recordType: 'WeeklyRota',
        recordId: rota._id,
        details: description,
        req
      });
    }
  }
  await logAction({
    user: req.user, action: 'ROTA_DRAFT_SAVED', recordType: 'WeeklyRota', recordId: rota._id,
    details: `Saved ${week.weekStart} rota draft using ${generationMethod}.`, req
  });
  return res.json({ success: true, rota: cleanRota(rota), validation });
}

function handleError(res, error) {
  if (error instanceof RotaError) return res.status(error.status).json({ success: false, message: error.message, ...error.details });
  if (error?.code === 11000) return res.status(409).json({ success: false, message: 'An employee already has a published shift on that date.' });
  if (error?.name === 'VersionError') return res.status(409).json({ success: false, message: 'This rota changed in another request. Refresh it and retry your changes.' });
  if (error?.name === 'ValidationError' || error?.name === 'CastError') {
    return res.status(400).json({ success: false, message: 'The rota request contains invalid data.' });
  }
  console.error('Rota API request failed:', error?.message || error);
  return res.status(500).json({ success: false, message: 'Unable to complete the rota request.' });
}

exports.dashboard = async (req, res) => {
  try {
    return res.json(await getWeekData(req.query.weekStart));
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

exports.getWeek = async (req, res) => {
  try {
    return res.json(await getWeekData(req.params.weekStart));
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

exports.saveDraft = async (req, res) => {
  try { return await persistDraft(req, res, req.body); } catch (error) { return handleError(res, error); }
};

exports.setAssignmentLock = async (req, res) => {
  try {
    const week = getWeek(req.params.weekStart);
    checkObjectId(req.params.assignmentId, 'assignmentId');
    if (typeof req.body.locked !== 'boolean') throw new RotaError(400, 'locked must be a boolean.');
    const rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
    if (!rota) throw new RotaError(404, 'No rota draft exists for this week.');
    if (rota.status === 'ARCHIVED') throw new RotaError(409, 'An archived rota cannot be changed.');
    if (rota.status === 'PUBLISHED' && req.body.revisePublished !== true) {
      throw new RotaError(409, 'This rota is published. Confirm a revision before changing it.');
    }
    const assignment = rota.assignments.id(req.params.assignmentId);
    if (!assignment) throw new RotaError(404, 'Rota assignment not found.');
    assignment.locked = req.body.locked;
    if (rota.status === 'PUBLISHED') rota.status = 'DRAFT';
    rota.updatedBy = req.user._id;
    await rota.save();
    await logAction({
      user: req.user,
      action: req.body.locked ? 'ROTA_ASSIGNMENT_LOCKED' : 'ROTA_ASSIGNMENT_UNLOCKED',
      recordType: 'WeeklyRota',
      recordId: rota._id,
      details: `${req.body.locked ? 'Locked' : 'Unlocked'} assignment ${assignment._id} for ${assignment.dateKey}.`,
      req
    });
    return res.json({ success: true, rota: cleanRota(rota) });
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

exports.validateWeek = async (req, res) => {
  try {
    const week = getWeek(req.params.weekStart);
    const rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
    if (!rota) throw new RotaError(404, 'No rota draft exists for this week.');
    const validation = await buildValidation(rota, rota);
    rota.validation = validation;
    await rota.save();
    return res.json({ success: true, rota: cleanRota(rota), validation });
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

exports.publish = async (req, res) => {
  let session;
  try {
    const week = getWeek(req.params.weekStart);
    const rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
    if (!rota) throw new RotaError(404, 'No rota draft exists for this week.');
    if (rota.status === 'ARCHIVED') throw new RotaError(409, 'An archived rota cannot be published.');
    const validation = await buildValidation(rota, rota);
    rota.validation = validation;
    if (!validation.valid) {
      await rota.save();
      return res.status(422).json({ success: false, message: 'Rota has validation errors and cannot be published.', rota: cleanRota(rota), validation });
    }
    await RotaAssignmentClaim.init();
    session = await mongoose.startSession();
    session.startTransaction();
    const newClaims = rota.assignments.map(assignment => ({
      employeeId: assignment.employeeId, dateKey: assignment.dateKey, rotaId: rota._id,
      assignmentId: assignment._id, shopId: assignment.shopId
    }));
    const retainedKeys = new Set(newClaims.map(claim => `${id(claim.employeeId)}:${claim.dateKey}`));
    const priorClaims = await RotaAssignmentClaim.find({ rotaId: rota._id }).session(session);
    for (const claim of priorClaims) {
      if (!retainedKeys.has(`${id(claim.employeeId)}:${claim.dateKey}`)) {
        await RotaAssignmentClaim.deleteOne({ _id: claim._id }, { session });
      }
    }
    for (const claim of newClaims) {
      await RotaAssignmentClaim.updateOne(
        { employeeId: claim.employeeId, dateKey: claim.dateKey },
        { $set: { ...claim } }, { upsert: true, session }
      );
    }
    const publishedAt = new Date();
    const version = {
      version: rota.publishedVersions.length + 1,
      assignments: rota.assignments,
      staffingTargets: rota.staffingTargets,
      generationMethod: rota.generationMethod,
      instructionText: rota.instructionText,
      publishedAt,
      publishedBy: req.user._id
    };
    rota.publishedVersions.push(version);
    rota.status = 'PUBLISHED';
    rota.publishedAt = publishedAt;
    rota.publishedBy = req.user._id;
    rota.updatedBy = req.user._id;
    await rota.save({ session });
    await session.commitTransaction();
    await logAction({
      user: req.user, action: 'ROTA_PUBLISHED', recordType: 'WeeklyRota', recordId: rota._id,
      details: `Published ${week.weekStart} rota version ${version.version}.`, req
    });
    return res.json({ success: true, rota: cleanRota(rota), validation });
  } catch (error) {
    if (session?.inTransaction()) await session.abortTransaction().catch(() => {});
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  } finally {
    if (session) await session.endSession();
  }
};

exports.archive = async (req, res) => {
  try {
    const week = getWeek(req.params.weekStart);
    const rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
    if (!rota) throw new RotaError(404, 'No rota exists for this week.');
    if (rota.status !== 'PUBLISHED') throw new RotaError(409, 'Only a published rota can be archived.');
    rota.status = 'ARCHIVED';
    rota.updatedBy = req.user._id;
    await rota.save();
    await logAction({
      user: req.user,
      action: 'ROTA_ARCHIVED',
      recordType: 'WeeklyRota',
      recordId: rota._id,
      details: `Archived the ${week.weekStart} weekly rota.`,
      req
    });
    return res.json({ success: true, rota: cleanRota(rota) });
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

exports.discardDraft = async (req, res) => {
  try {
    const week = getWeek(req.params.weekStart);
    const rota = await WeeklyRota.findOne({ weekStart: week.weekStart });
    if (!rota) throw new RotaError(404, 'No draft exists for this week.');
    if (rota.publishedVersions.length || rota.status === 'PUBLISHED' || rota.status === 'ARCHIVED') {
      throw new RotaError(409, 'A rota with publication history cannot be discarded. Archive it instead.');
    }
    await WeeklyRota.deleteOne({ _id: rota._id });
    await logAction({
      user: req.user,
      action: 'ROTA_DRAFT_DISCARDED',
      recordType: 'WeeklyRota',
      recordId: rota._id,
      details: `Discarded the ${week.weekStart} rota draft.`,
      req
    });
    return res.json({ success: true });
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

function validateAvailabilityEntry(entry) {
  if (!entry || !mongoose.isValidObjectId(entry.employeeId)) throw new RotaError(400, 'employeeId must be a valid ID.');
  if (!isDateKey(entry.dateKey)) throw new RotaError(400, 'dateKey must be a valid YYYY-MM-DD date.');
  if (!['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN'].includes(entry.status)) throw new RotaError(400, 'status must be AVAILABLE, UNAVAILABLE, or UNKNOWN.');
  if (typeof entry.confirmed !== 'boolean') throw new RotaError(400, 'confirmed must be a boolean.');
  const intervalError = validateIntervals(entry.intervals || []);
  if (intervalError) throw new RotaError(400, intervalError);
  if (entry.status !== 'AVAILABLE' && (entry.intervals || []).length) {
    throw new RotaError(400, 'Intervals may only be provided for AVAILABLE status.');
  }
  return {
    employeeId: entry.employeeId, dateKey: entry.dateKey, status: entry.status,
    intervals: entry.intervals || [], confirmed: entry.confirmed,
    reason: String(entry.reason || '').slice(0, 1000)
  };
}

exports.saveAvailability = async (req, res) => {
  try {
    const data = validateAvailabilityEntry(req.body);
    const employee = await Employee.findById(data.employeeId).select('employmentStatus');
    if (!employee) throw new RotaError(404, 'Employee not found.');
    if (employee.employmentStatus !== 'Active') throw new RotaError(400, 'Availability can only be set for an active employee.');
    await RotaAvailability.init();
    const availability = await RotaAvailability.findOneAndUpdate(
      { employeeId: data.employeeId, dateKey: data.dateKey },
      { $set: { ...data, updatedBy: req.user._id }, $setOnInsert: { createdBy: req.user._id } }, { new: true, upsert: true, runValidators: true }
    );
    await logAction({ user: req.user, action: 'ROTA_AVAILABILITY_UPDATED', recordType: 'RotaAvailability', recordId: availability._id, details: `Updated availability for ${data.dateKey}.`, req });
    return res.json({ success: true, availability });
  } catch (error) { return handleError(res, error); }
};

exports.saveAvailabilityBulk = async (req, res) => {
  try {
    if (!Array.isArray(req.body.entries) || !req.body.entries.length || req.body.entries.length > 500) {
      throw new RotaError(400, 'entries must contain between 1 and 500 availability entries.');
    }
    const entries = req.body.entries.map(validateAvailabilityEntry);
    const unique = new Set(entries.map(entry => `${entry.employeeId}:${entry.dateKey}`));
    if (unique.size !== entries.length) throw new RotaError(400, 'Bulk availability cannot contain duplicate employee/date entries.');
    const employeeIds = [...new Set(entries.map(entry => entry.employeeId))];
    const activeEmployees = await Employee.find({ _id: { $in: employeeIds }, employmentStatus: 'Active' }).select('_id');
    if (activeEmployees.length !== employeeIds.length) throw new RotaError(400, 'Every availability entry must belong to an active employee.');
    await RotaAvailability.init();
    const operations = entries.map(data => ({
      updateOne: {
        filter: { employeeId: data.employeeId, dateKey: data.dateKey },
        update: { $set: { ...data, updatedBy: req.user._id }, $setOnInsert: { createdBy: req.user._id } },
        upsert: true
      }
    }));
    await RotaAvailability.bulkWrite(operations, { ordered: true });
    const availability = await RotaAvailability.find({
      $or: entries.map(entry => ({ employeeId: entry.employeeId, dateKey: entry.dateKey }))
    });
    await logAction({ user: req.user, action: 'ROTA_AVAILABILITY_BULK_UPDATED', recordType: 'RotaAvailability', details: `Updated ${entries.length} availability records.`, req });
    return res.json({ success: true, availability });
  } catch (error) { return handleError(res, error); }
};

exports.getAvailability = async (req, res) => {
  try {
    const week = getWeek(req.query.weekStart);
    const availability = await RotaAvailability.find({ dateKey: { $gte: week.weekStart, $lte: week.weekEnd } }).sort({ dateKey: 1 }).lean();
    return res.json({ success: true, weekStart: week.weekStart, weekEnd: week.weekEnd, availability });
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

exports.history = async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);
    const rotas = await WeeklyRota.find({ 'publishedVersions.0': { $exists: true } })
      .sort({ updatedAt: -1 }).limit(limit).select('weekStart weekEnd status publishedVersions updatedAt').lean();
    return res.json({ success: true, rotas });
  } catch (error) { return handleError(res, error); }
};

exports.employeeWeek = async (req, res) => {
  try {
    const week = getWeek(req.params.weekStart);
    checkObjectId(req.params.employeeId, 'employeeId');
    const employee = await Employee.findById(req.params.employeeId).select('name employeeId employmentStatus');
    if (!employee) throw new RotaError(404, 'Employee not found.');
    const [rota, availability] = await Promise.all([
      WeeklyRota.findOne({ weekStart: week.weekStart }).lean(),
      RotaAvailability.find({ employeeId: employee._id, dateKey: { $gte: week.weekStart, $lte: week.weekEnd } }).sort({ dateKey: 1 }).lean()
    ]);
    const assignments = (rota?.assignments || []).filter(item => id(item.employeeId) === id(employee._id));
    return res.json({ success: true, weekStart: week.weekStart, weekEnd: week.weekEnd, employee, assignments, availability, rota: rota ? { ...rota, assignments } : null });
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};

async function getExportData(weekStart, employeeId) {
  const week = getWeek(weekStart);
  const rota = await WeeklyRota.findOne({ weekStart: week.weekStart }).lean();
  if (!rota) throw new RotaError(404, 'No rota exists for this week.');
  const query = employeeId ? { _id: employeeId } : { _id: { $in: [...new Set(rota.assignments.map(a => a.employeeId))] } };
  const [employees, shops] = await Promise.all([
    Employee.find(query).select('name employeeId').lean(),
    Shop.find({ _id: { $in: [...new Set(rota.assignments.map(a => a.shopId))] } }).select('name code').lean()
  ]);
  const employeesById = new Map(employees.map(employee => [id(employee._id), employee]));
  const shopsById = new Map(shops.map(shop => [id(shop._id), shop]));
  const assignments = rota.assignments
    .filter(a => !employeeId || id(a.employeeId) === id(employeeId))
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.startTime.localeCompare(b.startTime));
  return { week, rota, assignments, employeesById, shopsById };
}

const SHOP_EXPORT_PALETTE = {
  station:   { name: 'Station Cycles',   excelFill: 'FFCCE5FF', pdfHex: '#cce5ff', pillBg: '#cce5ff', text: '#002060', border: '#bae6fd', lightTint: '#f0f9ff' },
  camden:    { name: 'Camden Cycles',    excelFill: 'FFFFF3CD', pdfHex: '#fff3cd', pillBg: '#fff3cd', text: '#664d03', border: '#fde68a', lightTint: '#fffbeb' },
  chelsea:   { name: 'Chelsea Bikes',    excelFill: 'FFD1ECF1', pdfHex: '#d1ecf1', pillBg: '#d1ecf1', text: '#055160', border: '#99f6e4', lightTint: '#f0fdfa' },
  edgware:   { name: 'Edgware Cycles',   excelFill: 'FFA5F3FC', pdfHex: '#a5f3fc', pillBg: '#a5f3fc', text: '#004d40', border: '#a5f3fc', lightTint: '#ecfeff' },
  southwark: { name: 'Southwark Cycles', excelFill: 'FFFEF08A', pdfHex: '#fef08a', pillBg: '#fef08a', text: '#554400', border: '#fef08a', lightTint: '#fefce8' },
  leebridge: { name: 'Leebridge Cycles', excelFill: 'FFD4EDDA', pdfHex: '#d4edda', pillBg: '#d4edda', text: '#0f5132', border: '#bbf7d0', lightTint: '#f0fdf4' },
  leabridge: { name: 'Leebridge Cycles', excelFill: 'FFD4EDDA', pdfHex: '#d4edda', pillBg: '#d4edda', text: '#0f5132', border: '#bbf7d0', lightTint: '#f0fdf4' }
};

function getShopPalette(shopName = '') {
  const lower = String(shopName || '').toLowerCase();
  for (const [key, val] of Object.entries(SHOP_EXPORT_PALETTE)) {
    if (lower.includes(key)) return val;
  }
  return { name: shopName, excelFill: 'FFE2E8F0', pdfHex: '#e2e8f0', pillBg: '#e2e8f0', text: '#1e293b', border: '#cbd5e1', lightTint: '#f8fafc' };
}

function isHalfDayAssignment(assignment) {
  return assignment.status === 'CUSTOM' && /\bhalf(?:[\s-]?day)?\b/i.test(assignment.note || '');
}

function getRotaStatusTextColor(status) {
  if (status === 'OFF') return '#dc2626';
  if (status === 'CUSTOM') return '#1d4ed8';
  if (status === 'LOANED') return '#1d4ed8';
  if (status === 'NOT_ASSIGNED') return '#475569';
  return '#166534';
}

function hasAvailableDayAtShop(employeeId, shopId, weekDates, cellMap, employeeDayAssignments) {
  const employeeIdValue = id(employeeId);
  return weekDates.some(({ iso }) => {
    const dayAssignment = employeeDayAssignments.get(`${employeeIdValue}:${iso}`);
    if (dayAssignment?.status === 'WORKING') {
      return dayAssignment.shopId === shopId;
    }

    const cell = cellMap[`${shopId}:${employeeIdValue}:${iso}`];
    if (cell) {
      if (cell.status === 'AVAILABLE' || cell.status === 'CUSTOM') return true;
      if (cell.status === 'LOANED') return getActualShopId(cell) === shopId;
      if (cell.status === 'OFF') return false;
    }

    if (dayAssignment?.status === 'OFF') return false;
    return true;
  });
}

function addIncomingWorkersToRosters(rosterMap, assignments, employeesById, shopsById) {
  assignments.forEach(assignment => {
    if (assignment.status === 'OFF') return;
    const shopId = getActualShopId(assignment);
    const employeeId = id(assignment.employeeId);
    if (!rosterMap[shopId]) rosterMap[shopId] = { shopName: shopsById[shopId] || 'Shop', employees: [] };
    if (rosterMap[shopId].employees.some(employee => employee._id === employeeId)) return;
    const employee = employeesById.get(employeeId);
    if (employee) rosterMap[shopId].employees.push({ _id: employeeId, name: employee.name || '' });
  });
}

function isFloatingArslan(name) {
  return typeof name === 'string' && /ars[al]*an/i.test(name);
}

function resolveFloatingDayDisplay(empId, dateIso, employeeDayAssignments, cellMap, shopsById, allShops) {
  const dayAssignment = employeeDayAssignments.get(`${empId}:${dateIso}`);
  if (dayAssignment?.status === 'WORKING') {
    const sName = dayAssignment.shopName || shopsById[dayAssignment.shopId] || 'Shop';
    const customNote = (dayAssignment.assignmentStatus === 'CUSTOM' && dayAssignment.note && !dayAssignment.note.startsWith('Loaned') && !dayAssignment.note.startsWith('At '))
      ? dayAssignment.note
      : '';
    return { status: 'LOANED', label: customNote ? `${sName} (${customNote})` : sName, shopName: sName, shopId: id(dayAssignment.shopId), note: customNote };
  }
  if (dayAssignment?.status === 'OFF') {
    return { status: 'OFF', label: 'OFF', shopName: '', shopId: '', note: '' };
  }
  for (const s of allShops) {
    const cell = cellMap[`${id(s._id)}:${empId}:${dateIso}`];
    if (!cell) continue;
    if (cell.status === 'LOANED') {
      const targetShopId = id(cell.shopId);
      const targetShop = shopsById[targetShopId] || 'Shop';
      return { status: 'LOANED', label: targetShop, shopName: targetShop, shopId: targetShopId, note: '' };
    }
    if (cell.status === 'AVAILABLE' || cell.status === 'CUSTOM') {
      const sId = id(s._id);
      const sName = shopsById[sId] || s.name;
      return { status: 'LOANED', label: cell.note ? `${sName} (${cell.note})` : sName, shopName: sName, shopId: sId, note: cell.note || '' };
    }
  }
  return { status: 'OFF', label: 'OFF', shopName: '', shopId: '', note: '' };
}

function filterUnavailableShopRosterEmployees(rosterMap, weekDates, cellMap, employeeDayAssignments) {
  Object.entries(rosterMap).forEach(([shopId, roster]) => {
    roster.employees = roster.employees.filter(employee =>
      hasAvailableDayAtShop(employee._id, shopId, weekDates, cellMap, employeeDayAssignments)
    );
  });
}

exports.exportExcel = async (req, res) => {
  try {
    const employeeId = req.params.employeeId;
    if (employeeId) checkObjectId(employeeId, 'employeeId');
    const weekStart = req.params.weekStart;
    const week = getWeek(weekStart);

    // If single employee export requested
    if (employeeId) {
      const data = await getExportData(weekStart, employeeId);
      if (!data.employeesById.has(employeeId)) throw new RotaError(404, 'Employee not found or has no shifts in this rota.');
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Weekly Rota');
      sheet.columns = [
        { header: 'Date', key: 'date', width: 14 }, { header: 'Employee', key: 'employee', width: 28 },
        { header: 'Employee ID', key: 'employeeId', width: 16 }, { header: 'Shop', key: 'shop', width: 26 },
        { header: 'Start', key: 'start', width: 12 }, { header: 'End', key: 'end', width: 12 },
        { header: 'Locked', key: 'locked', width: 12 }
      ];
      for (const assignment of data.assignments) {
        const employee = data.employeesById.get(id(assignment.employeeId));
        const shop = data.shopsById.get(id(assignment.shopId));
        sheet.addRow({
          date: assignment.dateKey, employee: employee?.name || '', employeeId: employee?.employeeId || '',
          shop: shop?.name || '', start: assignment.startTime, end: assignment.endTime,
          locked: assignment.locked ? 'Yes' : 'No'
        });
      }
      sheet.getRow(1).font = { bold: true };
      await logAction({
        user: req.user,
        action: 'ROTA_EXPORTED',
        recordType: 'WeeklyRota',
        details: `Exported employee ${employeeId} rota for ${data.week.weekStart} as Excel.`,
        req
      });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="rota-employee-${data.week.weekStart}.xlsx"`);
      await workbook.xlsx.write(res);
      return res.end();
    }

    // FULL MULTI-SHOP UNIFIED ROTA SPREADSHEET (Matches uploaded template)
    const rota = await WeeklyRota.findOne({ weekStart: week.weekStart })
      .populate('shopRoster.shopId', 'name')
      .populate('shopRoster.employeeIds', 'name')
      .lean();
    if (!rota) throw new RotaError(404, 'No rota exists for this week.');

    const allShops = await Shop.find({ isActive: true }).select('name').lean();
    const shopsById = {};
    allShops.forEach(s => { shopsById[id(s._id)] = s.name; });

    // Cell lookup — keyed by homeShopId:empId:dateKey
    const cellMap = {};
    for (const a of (rota.assignments || [])) {
      const hId = id(a.homeShopId || a.shopId);
      const eId = id(a.employeeId);
      const dKey = String(a.dateKey).slice(0, 10);
      cellMap[`${hId}:${eId}:${dKey}`] = a;
    }
    const employeeDayAssignments = getEmployeeDayAssignments(rota.assignments, shopsById);

    // Shop roster lookup
    const rosterMap = {};
    for (const sr of (rota.shopRoster || [])) {
      const sId = id(sr.shopId?._id || sr.shopId);
      rosterMap[sId] = {
        shopName: sr.shopId?.name || '',
        employees: (sr.employeeIds || []).map(e => ({ _id: id(e._id || e), name: e.name || '' }))
      };
    }
    const rosterEmployeesById = new Map(
      Object.values(rosterMap).flatMap(roster => roster.employees.map(employee => [employee._id, employee]))
    );
    if (mongoose.connection?.readyState === 1) {
      const missingEmployeeIds = [...new Set((rota.assignments || []).map(a => id(a.employeeId)))].filter(eId => !rosterEmployeesById.has(eId));
      if (missingEmployeeIds.length > 0) {
        const extraEmployees = await Employee.find({ _id: { $in: missingEmployeeIds } }).select('name').lean();
        extraEmployees.forEach(e => rosterEmployeesById.set(id(e._id), { _id: id(e._id), name: e.name || '' }));
      }
    }
    addIncomingWorkersToRosters(rosterMap, rota.assignments || [], rosterEmployeesById, shopsById);

    const DAYS = ['SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY'];
    const weekDates = [];
    const base = new Date(`${week.weekStart}T12:00:00.000Z`);
    for (let i = 0; i < 7; i++) {
      const d = new Date(base);
      d.setUTCDate(base.getUTCDate() + i);
      const iso = d.toISOString().slice(0, 10);
      const formatted = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'long', year: 'numeric' }).format(d);
      const shortDate = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).format(d);
      weekDates.push({ iso, formatted, shortDate, dayLabel: DAYS[i] });
    }
    filterUnavailableShopRosterEmployees(rosterMap, weekDates, cellMap, employeeDayAssignments);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('ROTA', { views: [{ showGridLines: true }] });

    sheet.columns = [
      { width: 22 }, // A: Name
      { width: 18 }, // B: Sun
      { width: 18 }, // C: Mon
      { width: 18 }, // D: Tue
      { width: 18 }, // E: Wed
      { width: 18 }, // F: Thu
      { width: 18 }, // G: Fri
      { width: 18 }  // H: Sat
    ];

    const thinBorder = {
      top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
    };
    const thickBottom = {
      ...thinBorder,
      bottom: { style: 'medium', color: { argb: 'FF000000' } }
    };

    // Row 1: ROTA Title Banner
    sheet.mergeCells('A1:H1');
    const titleRow = sheet.getRow(1);
    titleRow.height = 30;
    const titleCell = sheet.getCell('A1');
    titleCell.value = 'ROTA';
    titleCell.font = { name: 'Arial', size: 16, bold: true, color: { argb: 'FF0F172A' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };

    // Row 2: Subtitle with Date Range
    sheet.mergeCells('A2:H2');
    const subRow = sheet.getRow(2);
    subRow.height = 20;
    const subCell = sheet.getCell('A2');
    subCell.value = `(${weekDates[0].shortDate} to ${weekDates[6].shortDate})`;
    subCell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF475569' } };
    subCell.alignment = { horizontal: 'center', vertical: 'middle' };
    subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };

    // Row 3: Top Date Bar
    const topDateRow = sheet.getRow(3);
    topDateRow.height = 20;
    sheet.getCell('A3').value = '';
    sheet.getCell('A3').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    sheet.getCell('A3').border = thinBorder;
    for (let i = 0; i < 7; i++) {
      const colLetter = String.fromCharCode(66 + i);
      const c = sheet.getCell(`${colLetter}3`);
      c.value = weekDates[i].formatted;
      c.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF1E293B' } };
      c.alignment = { horizontal: 'center', vertical: 'middle' };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
      c.border = thinBorder;
    }

    let currentRowNum = 4;
    const grandTotals = new Array(7).fill(0);

    const shopOrder = allShops
      .map(s => id(s._id))
      .filter(sid => rosterMap[sid] || (rota.assignments || []).some(assignment =>
        assignment.status !== 'OFF' && getActualShopId(assignment) === sid
      ));
    Object.keys(rosterMap).forEach(sid => { if (!shopOrder.includes(sid)) shopOrder.push(sid); });

    for (const shopId of shopOrder) {
      const roster = rosterMap[shopId] || { shopName: shopsById[shopId] || 'Shop', employees: [] };
      const visibleEmployees = roster.employees.filter(emp => !isFloatingArslan(emp.name));
      const hasAssignedWorkers = (rota.assignments || []).some(assignment =>
        assignment.status !== 'OFF' && getActualShopId(assignment) === shopId && !isFloatingArslan(rosterEmployeesById.get(id(assignment.employeeId))?.name)
      );
      if (visibleEmployees.length === 0 && !hasAssignedWorkers) continue;
      const palette = getShopPalette(roster.shopName);

      // Shop Header Row (Merged A..H)
      sheet.mergeCells(`A${currentRowNum}:H${currentRowNum}`);
      const sHRow = sheet.getRow(currentRowNum);
      sHRow.height = 26;
      const sHCell = sheet.getCell(`A${currentRowNum}`);
      sHCell.value = roster.shopName;
      sHCell.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FF0F172A' } };
      sHCell.alignment = { horizontal: 'center', vertical: 'middle' };
      sHCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.excelFill } };
      for (let c = 1; c <= 8; c++) {
        sheet.getRow(currentRowNum).getCell(c).border = thickBottom;
      }
      currentRowNum++;

      // Subheader Row 1: Name | Dates
      const subH1 = sheet.getRow(currentRowNum);
      subH1.height = 18;
      const nCell = subH1.getCell(1);
      nCell.value = 'Name';
      nCell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF334155' } };
      nCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
      nCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.excelFill } };
      nCell.border = thinBorder;
      for (let i = 0; i < 7; i++) {
        const c = subH1.getCell(2 + i);
        c.value = weekDates[i].formatted;
        c.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF475569' } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.excelFill } };
        c.border = thinBorder;
      }
      currentRowNum++;

      // Subheader Row 2: (blank) | SUNDAY, MONDAY...
      const subH2 = sheet.getRow(currentRowNum);
      subH2.height = 18;
      const blankN = subH2.getCell(1);
      blankN.value = '';
      blankN.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.excelFill } };
      blankN.border = thinBorder;
      for (let i = 0; i < 7; i++) {
        const c = subH2.getCell(2 + i);
        c.value = weekDates[i].dayLabel;
        c.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF1E293B' } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.excelFill } };
        c.border = thinBorder;
      }
      currentRowNum++;

      // Worker Rows
      const shopWorkersByDay = Array.from({ length: 7 }, () => new Set());
      let visibleEmpIdx = 0;
      roster.employees.forEach((emp) => {
        const isFloating = isFloatingArslan(emp.name);
        const row = isFloating ? null : sheet.getRow(currentRowNum);
        if (row) {
          row.height = 20;
          const nameC = row.getCell(1);
          nameC.value = emp.name;
          nameC.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } };
          nameC.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
          nameC.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: visibleEmpIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC' } };
          nameC.border = thinBorder;
        }

        for (let i = 0; i < 7; i++) {
          const c = row ? row.getCell(2 + i) : null;
          const key = `${shopId}:${emp._id}:${weekDates[i].iso}`;
          const cell = cellMap[key];
          const dayAssignment = employeeDayAssignments.get(`${emp._id}:${weekDates[i].iso}`);
          if (c) {
            c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: visibleEmpIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC' } };
            c.border = thinBorder;
            c.alignment = { horizontal: 'center', vertical: 'middle' };
          }

          if (dayAssignment?.status === 'WORKING') {
            if (dayAssignment.shopId === shopId) {
              shopWorkersByDay[i].add(id(emp._id));
              let customNote = '';
              if (cell?.status === 'CUSTOM' && cell.note) {
                customNote = cell.note;
              } else if (dayAssignment.assignmentStatus === 'CUSTOM' && dayAssignment.note && !dayAssignment.note.startsWith('Loaned') && !dayAssignment.note.startsWith('At ')) {
                customNote = dayAssignment.note;
              }
              if (c) {
                c.value = customNote ? (customNote.startsWith('Available') ? customNote : `Available (${customNote})`) : 'Available';
                c.font = { name: 'Arial', size: 8, bold: false, color: { argb: 'FF0F172A' } };
              }
            } else if (c) {
              c.value = dayAssignment.shopName || shopsById[dayAssignment.shopId] || 'Other shop';
              c.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF2563EB' } };
            }
          } else if (dayAssignment?.status === 'OFF') {
            if (c) {
              c.value = 'OFF';
              c.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFDC2626' } };
            }
          } else if (cell) {
            if (cell.status === 'OFF') {
              if (c) {
                c.value = 'OFF';
                c.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFDC2626' } };
              }
            } else if (cell.status === 'LOANED') {
              const actualShop = getActualShopId(cell);
              if (actualShop === shopId) {
                shopWorkersByDay[i].add(id(emp._id));
                if (c) {
                  c.value = cell.note ? (cell.note.startsWith('Available') ? cell.note : `Available (${cell.note})`) : 'Available';
                  c.font = { name: 'Arial', size: 8, bold: false, color: { argb: 'FF0F172A' } };
                }
              } else if (c) {
                const targetShop = shopsById[id(cell.shopId)] || cell.note || 'Loaned';
                c.value = targetShop;
                c.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF2563EB' } };
              }
            } else {
              shopWorkersByDay[i].add(id(emp._id));
              if (c) {
                c.value = cell.note ? (cell.note.startsWith('Available') ? cell.note : `Available (${cell.note})`) : 'Available';
                c.font = { name: 'Arial', size: 8, bold: false, color: { argb: 'FF0F172A' } };
              }
            }
          } else {
            shopWorkersByDay[i].add(id(emp._id));
            if (c) {
              c.value = 'Available';
              c.font = { name: 'Arial', size: 8, bold: false, color: { argb: 'FF0F172A' } };
            }
          }
        }
        if (!isFloating) {
          visibleEmpIdx++;
          currentRowNum++;
        }
      });

      for (const assignment of rota.assignments || []) {
        if (assignment.status === 'OFF' || getActualShopId(assignment) !== shopId) continue;
        const dayIndex = weekDates.findIndex(day => day.iso === String(assignment.dateKey).slice(0, 10));
        if (dayIndex >= 0) shopWorkersByDay[dayIndex].add(id(assignment.employeeId));
      }
      const shopTotals = shopWorkersByDay.map(workers => workers.size);
      shopTotals.forEach((total, index) => { grandTotals[index] += total; });

      // Total Row for this Shop
      const totRow = sheet.getRow(currentRowNum);
      totRow.height = 20;
      const tLabel = totRow.getCell(1);
      tLabel.value = 'Total';
      tLabel.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF1E293B' } };
      tLabel.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
      tLabel.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
      tLabel.border = thinBorder;

      for (let i = 0; i < 7; i++) {
        const c = totRow.getCell(2 + i);
        c.value = shopTotals[i];
        c.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF0F172A' } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
        c.border = thinBorder;
      }
      currentRowNum++;
    }

    // Floating Arslan Shop-Matrix Block at Bottom of Excel Rota
    const floatingExcelEmployees = Array.from(rosterEmployeesById.values()).filter(emp => isFloatingArslan(emp.name));
    floatingExcelEmployees.forEach(emp => {
      sheet.mergeCells(`A${currentRowNum}:H${currentRowNum}`);
      const fHRow = sheet.getRow(currentRowNum);
      fHRow.height = 26;
      const fHCell = sheet.getCell(`A${currentRowNum}`);
      fHCell.value = emp.name;
      fHCell.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FF4C1D95' } };
      fHCell.alignment = { horizontal: 'center', vertical: 'middle' };
      fHCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDE9FE' } };
      for (let c = 1; c <= 8; c++) sheet.getRow(currentRowNum).getCell(c).border = thickBottom;
      currentRowNum++;

      const sub1 = sheet.getRow(currentRowNum);
      sub1.height = 18;
      sub1.getCell(1).value = 'Shop';
      sub1.getCell(1).font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF4C1D95' } };
      sub1.getCell(1).alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
      sub1.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDE9FE' } };
      sub1.getCell(1).border = thinBorder;
      for (let i = 0; i < 7; i++) {
        const c = sub1.getCell(2 + i);
        c.value = weekDates[i].formatted;
        c.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF4C1D95' } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDE9FE' } };
        c.border = thinBorder;
      }
      currentRowNum++;

      const sub2 = sheet.getRow(currentRowNum);
      sub2.height = 18;
      sub2.getCell(1).value = '';
      sub2.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDE9FE' } };
      sub2.getCell(1).border = thinBorder;
      for (let i = 0; i < 7; i++) {
        const c = sub2.getCell(2 + i);
        c.value = weekDates[i].dayLabel;
        c.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF4C1D95' } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDE9FE' } };
        c.border = thinBorder;
      }
      currentRowNum++;

      allShops.forEach((shop, shopIdx) => {
        const fRow = sheet.getRow(currentRowNum);
        fRow.height = 20;
        const nameC = fRow.getCell(1);
        nameC.value = shop.name;
        nameC.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } };
        nameC.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
        nameC.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: shopIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC' } };
        nameC.border = thinBorder;

        for (let i = 0; i < 7; i++) {
          const c = fRow.getCell(2 + i);
          const resolved = resolveFloatingDayDisplay(emp._id, weekDates[i].iso, employeeDayAssignments, cellMap, shopsById, allShops);
          const isAtThisShop = resolved.status !== 'OFF' && String(resolved.shopId) === String(id(shop._id));
          const isAtOtherShop = resolved.status !== 'OFF' && !isAtThisShop;
          c.alignment = { horizontal: 'center', vertical: 'middle' };
          c.border = thinBorder;
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: shopIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC' } };
          if (isAtThisShop) {
            c.value = resolved.note || 'Available';
            c.font = { name: 'Arial', size: 8.5, bold: false, color: { argb: 'FF0F172A' } };
          } else if (isAtOtherShop) {
            c.value = '★';
            c.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FFD97706' } };
          } else {
            c.value = 'OFF';
            c.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFDC2626' } };
          }
        }
        currentRowNum++;
      });
    });

    // Grand Total Row (Bottom across all shops)
    const gRow = sheet.getRow(currentRowNum);
    gRow.height = 24;
    const gLabel = gRow.getCell(1);
    gLabel.value = 'Grand Total';
    gLabel.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF0F172A' } };
    gLabel.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
    gLabel.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    gLabel.border = thickBottom;

    for (let i = 0; i < 7; i++) {
      const c = gRow.getCell(2 + i);
      c.value = grandTotals[i];
      c.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FF0F172A' } };
      c.alignment = { horizontal: 'center', vertical: 'middle' };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
      c.border = thickBottom;
    }

    await logAction({
      user: req.user,
      action: 'ROTA_EXPORTED',
      recordType: 'WeeklyRota',
      details: `Exported weekly rota for ${week.weekStart} as Excel (Multi-Shop Sheet).`,
      req
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Rota_${week.weekStart}.xlsx"`);
    await workbook.xlsx.write(res);
    return res.end();
  } catch (error) { return handleError(res, error); }
};

exports.exportPdf = async (req, res) => {
  try {
    const employeeId = req.params.employeeId;
    if (employeeId) checkObjectId(employeeId, 'employeeId');

    const weekStart = req.params.weekStart;
    const week = getWeek(weekStart);
    const currentScreenSnapshot = req.method === 'POST';
    let rota;
    if (currentScreenSnapshot) {
      const assignments = req.body?.assignments;
      const shopRoster = req.body?.shopRoster;
      const generationMethod = req.body?.generationMethod || 'MANUAL';
      const structuralError = validatePayload(assignments, undefined, generationMethod);
      if (structuralError) throw new RotaError(400, structuralError);
      if (!Array.isArray(shopRoster)) throw new RotaError(400, 'shopRoster must be an array.');
      if (assignments.some(assignment => !dateInWeek(assignment.dateKey, week.weekStart))) {
        throw new RotaError(400, 'All assignments must fall within the selected rota week.');
      }

      for (const assignment of assignments) {
        checkObjectId(assignment.employeeId, 'employeeId');
        checkObjectId(assignment.shopId, 'shopId');
      }
      const duplicateAssignments = findDuplicateEmployeeDates(assignments);
      if (duplicateAssignments.length) {
        throw new RotaError(422, 'The current rota contains conflicting assignments.', {
          conflicts: duplicateAssignments
        });
      }
      for (const roster of shopRoster) {
        checkObjectId(roster.shopId, 'shopId');
        if (!Array.isArray(roster.employeeIds)) throw new RotaError(400, 'Each shop roster must contain an employeeIds array.');
        roster.employeeIds.forEach(idValue => checkObjectId(idValue, 'employeeId'));
      }
      rota = { assignments, shopRoster };
    } else {
      rota = await WeeklyRota.findOne({ weekStart: week.weekStart })
        .populate('shopRoster.shopId', 'name')
        .populate('shopRoster.employeeIds', 'name')
        .lean();
      if (!rota) throw new RotaError(404, 'No rota exists for this week.');
    }

    // Fetch all shops in order
    const allShops = await Shop.find({ isActive: true }).select('name').lean();
    const shopsById = {};
    allShops.forEach(shop => { shopsById[id(shop._id)] = shop.name; });

    let employeesById = null;
    if (currentScreenSnapshot) {
      const employeeIds = [...new Set(rota.shopRoster.flatMap(roster => roster.employeeIds.map(id)) )];
      const employees = employeeIds.length
        ? await Employee.find({ _id: { $in: employeeIds } }).select('name').lean()
        : [];
      employeesById = new Map(employees.map(employee => [id(employee._id), employee]));
      if (employeesById.size !== employeeIds.length) {
        throw new RotaError(400, 'The current screen rota references an employee that no longer exists.');
      }
      if (rota.shopRoster.some(roster => !shopsById[id(roster.shopId)])) {
        throw new RotaError(400, 'The current screen rota references a shop that is not active.');
      }
    }

    // Build shopRoster lookup
    const rosterMap = {};
    for (const sr of (rota.shopRoster || [])) {
      const sId = id(sr.shopId?._id || sr.shopId);
      rosterMap[sId] = {
        shopName: sr.shopId?.name || shopsById[sId] || '',
        employees: (sr.employeeIds || []).map(e => {
          const employeeIdValue = id(e._id || e);
          return {
            _id: employeeIdValue,
            name: e.name || employeesById?.get(employeeIdValue)?.name || ''
          };
        })
      };
    }
    const rosterEmployeesById = new Map(
      Object.values(rosterMap).flatMap(roster => roster.employees.map(employee => [employee._id, employee]))
    );
    employeesById?.forEach((employee, employeeId) => {
      if (!rosterEmployeesById.has(employeeId)) rosterEmployeesById.set(employeeId, employee);
    });
    if (mongoose.connection?.readyState === 1) {
      const missingEmployeeIds = [...new Set((rota.assignments || []).map(a => id(a.employeeId)))].filter(eId => !rosterEmployeesById.has(eId));
      if (missingEmployeeIds.length > 0) {
        const extraEmployees = await Employee.find({ _id: { $in: missingEmployeeIds } }).select('name').lean();
        extraEmployees.forEach(e => rosterEmployeesById.set(id(e._id), { _id: id(e._id), name: e.name || '' }));
      }
    }
    addIncomingWorkersToRosters(rosterMap, rota.assignments || [], rosterEmployeesById, shopsById);

    const cellMap = {};
    for (const a of (rota.assignments || [])) {
      const hId = id(a.homeShopId || a.shopId);
      const eId = id(a.employeeId);
      const dKey = String(a.dateKey).slice(0, 10);
      cellMap[`${hId}:${eId}:${dKey}`] = a;
    }

    const employeeDayAssignments = getEmployeeDayAssignments(rota.assignments, shopsById);

    const DAYS = ['SUN','MON','TUE','WED','THU','FRI','SAT'];
    const DAY_LABELS = ['SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY'];
    const weekDates = [];
    const base = new Date(`${week.weekStart}T12:00:00.000Z`);
    for (let i = 0; i < 7; i++) {
      const d = new Date(base);
      d.setUTCDate(base.getUTCDate() + i);
      const iso = d.toISOString().slice(0, 10);
      const formatted = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
      weekDates.push({ iso, formatted, day: DAYS[i], dayLabel: DAY_LABELS[i] });
    }
    filterUnavailableShopRosterEmployees(rosterMap, weekDates, cellMap, employeeDayAssignments);

    // PDF setup
    const PAGE_W = 841.89; // A4 landscape width
    const PAGE_H = 595.28; // A4 landscape height
    const MARGIN = 24;
    const doc = new PDFDocument({ margin: MARGIN, size: 'A4', layout: 'landscape' });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Weekly_Rota_${weekStart}.pdf"`);
    doc.pipe(res);

    const usableW = PAGE_W - MARGIN * 2;
    const NAME_COL = 84;
    const DAY_COL = (usableW - NAME_COL) / 7;

    const COLORS = {
      headerBg:    '#f8fafc',
      headerText:  '#0f172a',
      headerSub:   '#475569',
      shopText:    '#0f172a',
      dateBg:      '#e2e8f0',
      dateText:    '#1e293b',
      border:      '#cbd5e1',
      darkBorder:  '#94a3b8',
      white:       '#ffffff',
    };

    let y = MARGIN;

    const fillRect = (x, yPos, w, h, bg) => {
      doc.rect(x, yPos, w, h).fillColor(bg).fill();
    };

    const drawCellBorder = (x, yPos, w, h, color = '#cbd5e1', width = 0.5) => {
      doc.rect(x, yPos, w, h).strokeColor(color).lineWidth(width).stroke();
    };

    const cellText = (text, x, yPos, w, h, color, size, bold = false, align = 'center') => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica')
         .fontSize(size)
         .fillColor(color)
         .text(text, x + 2, yPos + (h - size) / 2 - 1, { width: w - 4, align, lineBreak: false });
    };

    const drawPill = (x, yPos, w, h, bg, text, textColor, fontSize = 7.5, bold = true) => {
      const pillPadX = 3;
      const pillPadY = 1.5;
      const pillW = Math.max(12, w - pillPadX * 2);
      const pillH = Math.max(11, h - pillPadY * 2);
      const pillX = x + pillPadX;
      const pillY = yPos + pillPadY;

      doc.roundedRect(pillX, pillY, pillW, pillH, 3).fillColor(bg).fill();
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica')
         .fontSize(fontSize)
         .fillColor(textColor)
         .text(text, pillX + 1, pillY + (pillH - fontSize) / 2 - 0.5, { width: pillW - 2, align: 'center', lineBreak: false });
    };

    const drawPageHeader = () => {
      // Clean Title Bar - NO BLACK BACKGROUND
      const TITLE_H = 28;
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#0f172a')
         .text('ROTA', MARGIN, y + 2, { width: usableW, align: 'center' });
      doc.font('Helvetica').fontSize(9.5).fillColor('#475569')
         .text(`(${weekDates[0].formatted} to ${weekDates[6].formatted})`, MARGIN, y + 18, { width: usableW, align: 'center' });
      y += TITLE_H;

      // Top Date Bar
      const DATE_BAR_H = 18;
      fillRect(MARGIN, y, NAME_COL, DATE_BAR_H, '#cbd5e1');
      drawCellBorder(MARGIN, y, NAME_COL, DATE_BAR_H, '#94a3b8', 0.6);

      for (let i = 0; i < 7; i++) {
        const x = MARGIN + NAME_COL + i * DAY_COL;
        fillRect(x, y, DAY_COL, DATE_BAR_H, '#e2e8f0');
        drawCellBorder(x, y, DAY_COL, DATE_BAR_H, '#94a3b8', 0.6);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1e293b')
           .text(weekDates[i].formatted.replace(/ \d{4}$/, ''), x + 1, y + 4.5, { width: DAY_COL - 2, align: 'center', lineBreak: false });
      }
      y += DATE_BAR_H + 4;
    };

    drawPageHeader();

    const grandTotals = new Array(7).fill(0);
    const shopOrder = allShops
      .map(s => id(s._id))
      .filter(sid => rosterMap[sid] || (rota.assignments || []).some(assignment =>
        assignment.status !== 'OFF' && getActualShopId(assignment) === sid
      ));
    Object.keys(rosterMap).forEach(sid => { if (!shopOrder.includes(sid)) shopOrder.push(sid); });

    for (const shopId of shopOrder) {
      const roster = rosterMap[shopId] || { shopName: shopsById[shopId] || 'Shop', employees: [] };
      const visibleEmployees = roster.employees.filter(emp => !isFloatingArslan(emp.name));
      const hasAssignedWorkers = (rota.assignments || []).some(assignment =>
        assignment.status !== 'OFF' && getActualShopId(assignment) === shopId && !isFloatingArslan(rosterEmployeesById.get(id(assignment.employeeId))?.name)
      );
      if (visibleEmployees.length === 0 && !hasAssignedWorkers) continue;
      const palette = getShopPalette(roster.shopName);

      const ROW_H   = 17;
      const HEAD_H  = 20;
      const TOTAL_H = 16;
      const shopBlockH = HEAD_H + ROW_H + ROW_H + visibleEmployees.length * ROW_H + TOTAL_H;

      if (y + shopBlockH > PAGE_H - MARGIN - 25) {
        doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
        y = MARGIN;
        drawPageHeader();
      }

      // Shop Title Banner (Only keep background of shop name banner)
      fillRect(MARGIN, y, usableW, HEAD_H, palette.pdfHex);
      drawCellBorder(MARGIN, y, usableW, HEAD_H, palette.border || '#cbd5e1', 0.7);
      doc.font('Helvetica-Bold').fontSize(13).fillColor(palette.text || '#0f172a')
         .text(roster.shopName, MARGIN + 8, y + 4, { width: usableW - 16, align: 'left', lineBreak: false });
      y += HEAD_H;

      // Subheader Row 1: Name & Dates
      const subheadBg = palette.lightTint || '#f8fafc';
      fillRect(MARGIN, y, usableW, ROW_H, subheadBg);
      drawCellBorder(MARGIN, y, NAME_COL, ROW_H, '#cbd5e1', 0.5);
      cellText('Name', MARGIN + 4, y, NAME_COL - 6, ROW_H, '#1e293b', 8, true, 'left');
      for (let i = 0; i < 7; i++) {
        const x = MARGIN + NAME_COL + i * DAY_COL;
        drawCellBorder(x, y, DAY_COL, ROW_H, '#cbd5e1', 0.5);
        cellText(weekDates[i].formatted.replace(/ \d{4}$/, ''), x, y, DAY_COL, ROW_H, '#1e293b', 7.5, false);
      }
      y += ROW_H;

      // Subheader Row 2: Day of Week (SUNDAY, MONDAY...)
      fillRect(MARGIN, y, usableW, ROW_H, subheadBg);
      drawCellBorder(MARGIN, y, NAME_COL, ROW_H, '#cbd5e1', 0.5);
      for (let i = 0; i < 7; i++) {
        const x = MARGIN + NAME_COL + i * DAY_COL;
        drawCellBorder(x, y, DAY_COL, ROW_H, '#cbd5e1', 0.5);
        cellText(weekDates[i].dayLabel, x, y, DAY_COL, ROW_H, '#1e293b', 8, true);
      }
      y += ROW_H;

      const shopWorkersByDay = Array.from({ length: 7 }, () => new Set());
      roster.employees.forEach(emp => {
        const isFloating = isFloatingArslan(emp.name);
        if (!isFloating && y + ROW_H > PAGE_H - MARGIN - 40) {
          doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
          y = MARGIN;
          drawPageHeader();
        }

        if (!isFloating) {
          // PURE WHITE ROW BACKGROUND - OTHER SHOP BACKGROUND REMOVED
          fillRect(MARGIN, y, usableW, ROW_H, '#ffffff');
          drawCellBorder(MARGIN, y, NAME_COL, ROW_H, '#cbd5e1', 0.5);
          cellText(emp.name, MARGIN + 4, y, NAME_COL - 6, ROW_H, '#0f172a', 8.5, true, 'left');
        }

        for (let i = 0; i < 7; i++) {
          const x = MARGIN + NAME_COL + i * DAY_COL;
          if (!isFloating) {
            drawCellBorder(x, y, DAY_COL, ROW_H, '#cbd5e1', 0.5);
          }

          const key = `${shopId}:${emp._id}:${weekDates[i].iso}`;
          const cell = cellMap[key];
          const dayAssignment = employeeDayAssignments.get(`${emp._id}:${weekDates[i].iso}`);

          let label = 'Available';
          let status = 'AVAILABLE';

          if (dayAssignment?.status === 'WORKING') {
            if (dayAssignment.shopId === shopId) {
              shopWorkersByDay[i].add(id(emp._id));
              let customNote = '';
              if (cell?.status === 'CUSTOM' && cell.note) {
                customNote = cell.note;
              } else if (dayAssignment.assignmentStatus === 'CUSTOM' && dayAssignment.note && !dayAssignment.note.startsWith('Loaned') && !dayAssignment.note.startsWith('At ')) {
                customNote = dayAssignment.note;
              }
              if (customNote) {
                label = /^avail/i.test(customNote) ? customNote : `Avail. ${customNote}`;
                status = 'CUSTOM';
              } else {
                label = 'Available';
                status = 'AVAILABLE';
              }
            } else {
              label = dayAssignment.shopName || shopsById[dayAssignment.shopId] || 'Other shop';
              status = 'LOANED';
            }
          } else if (dayAssignment?.status === 'OFF') {
            label = 'OFF';
            status = 'OFF';
          } else if (cell) {
            if (cell.status === 'OFF') {
              label = 'OFF';
              status = 'OFF';
            } else if (cell.status === 'LOANED') {
              const actualShop = getActualShopId(cell);
              if (actualShop === shopId) {
                shopWorkersByDay[i].add(id(emp._id));
                const customNote = cell.note && !cell.note.startsWith('Loaned') && !cell.note.startsWith('At ') ? cell.note : '';
                if (customNote) {
                  label = /^avail/i.test(customNote) ? customNote : `Avail. ${customNote}`;
                  status = 'CUSTOM';
                } else {
                  label = 'Available';
                  status = 'AVAILABLE';
                }
              } else {
                const targetShop = shopsById[id(cell.shopId)] || cell.note || 'Loaned';
                label = targetShop;
                status = 'LOANED';
              }
            } else {
              shopWorkersByDay[i].add(id(emp._id));
              const customNote = cell.note || '';
              if (customNote) {
                label = /^avail/i.test(customNote) ? customNote : `Avail. ${customNote}`;
                status = 'CUSTOM';
              } else {
                label = 'Available';
                status = 'AVAILABLE';
              }
            }
          } else {
            // No assignment anywhere — default to Available
            label = 'Available';
            status = 'AVAILABLE';
            shopWorkersByDay[i].add(id(emp._id));
          }

          if (!isFloating) {
            if (status === 'OFF') {
              // Soft red pill for OFF
              drawPill(x, y, DAY_COL, ROW_H, '#fee2e2', 'OFF', '#dc2626', 8.5, true);
            } else if (status === 'LOANED') {
              // Pill matching the assigned target shop's color
              const targetPalette = getShopPalette(label);
              const loanedFontSize = label.length > 14 ? 6.5 : (label.length > 9 ? 7.5 : 8);
              drawPill(x, y, DAY_COL, ROW_H, targetPalette.pillBg || targetPalette.pdfHex || '#e0e7ff', label, targetPalette.text || '#1e40af', loanedFontSize, true);
            } else {
              // Available or custom hours: clean dark text on pure white background
              const availFontSize = label.length > 20 ? 6.5 : (label.length > 13 ? 7.5 : 8.5);
              cellText(label, x, y, DAY_COL, ROW_H, '#0f172a', availFontSize, label === 'Available', 'center');
            }
          }
        }

        if (!isFloating) {
          y += ROW_H;
        }
      });

      for (const assignment of rota.assignments || []) {
        if (assignment.status === 'OFF' || getActualShopId(assignment) !== shopId) continue;
        const dayIndex = weekDates.findIndex(day => day.iso === String(assignment.dateKey).slice(0, 10));
        if (dayIndex >= 0) shopWorkersByDay[dayIndex].add(id(assignment.employeeId));
      }
      const totals = shopWorkersByDay.map(workers => workers.size);
      totals.forEach((total, index) => { grandTotals[index] += total; });

      // Shop Total Row
      fillRect(MARGIN, y, usableW, TOTAL_H, palette.pdfHex);
      drawCellBorder(MARGIN, y, NAME_COL, TOTAL_H, '#cbd5e1', 0.6);
      cellText('TOTAL', MARGIN + 4, y, NAME_COL - 6, TOTAL_H, palette.text || '#0f172a', 8.5, true, 'left');
      for (let i = 0; i < 7; i++) {
        const x = MARGIN + NAME_COL + i * DAY_COL;
        drawCellBorder(x, y, DAY_COL, TOTAL_H, '#cbd5e1', 0.6);
        cellText(String(totals[i]), x, y, DAY_COL, TOTAL_H, palette.text || '#0f172a', 9, true, 'center');
      }
      y += TOTAL_H + 8;
    }

    // Floating Arslan Shop-Matrix Block at Bottom of PDF Rota
    const floatingPdfEmployees = Array.from(rosterEmployeesById.values()).filter(emp => isFloatingArslan(emp.name));
    if (floatingPdfEmployees.length > 0) {
      const ROW_H = 17;
      const HEAD_H = 20;
      for (const emp of floatingPdfEmployees) {
        const blockH = HEAD_H + ROW_H + ROW_H + allShops.length * ROW_H;
        if (y + blockH > PAGE_H - MARGIN - 25) {
          doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
          y = MARGIN;
          drawPageHeader();
        }

        fillRect(MARGIN, y, usableW, HEAD_H, '#ede9fe');
        drawCellBorder(MARGIN, y, usableW, HEAD_H, '#c4b5fd', 0.7);
        doc.font('Helvetica-Bold').fontSize(13).fillColor('#4c1d95')
           .text(emp.name, MARGIN + 8, y + 4, { width: usableW - 16, align: 'left', lineBreak: false });
        y += HEAD_H;

        fillRect(MARGIN, y, usableW, ROW_H, '#f5f3ff');
        drawCellBorder(MARGIN, y, NAME_COL, ROW_H, '#cbd5e1', 0.5);
        cellText('Shop', MARGIN + 4, y, NAME_COL - 6, ROW_H, '#4c1d95', 8, true, 'left');
        for (let i = 0; i < 7; i++) {
          const x = MARGIN + NAME_COL + i * DAY_COL;
          drawCellBorder(x, y, DAY_COL, ROW_H, '#cbd5e1', 0.5);
          cellText(weekDates[i].formatted.replace(/ \d{4}$/, ''), x, y, DAY_COL, ROW_H, '#4c1d95', 7.5, false);
        }
        y += ROW_H;

        fillRect(MARGIN, y, usableW, ROW_H, '#f5f3ff');
        drawCellBorder(MARGIN, y, NAME_COL, ROW_H, '#cbd5e1', 0.5);
        for (let i = 0; i < 7; i++) {
          const x = MARGIN + NAME_COL + i * DAY_COL;
          drawCellBorder(x, y, DAY_COL, ROW_H, '#cbd5e1', 0.5);
          cellText(weekDates[i].dayLabel, x, y, DAY_COL, ROW_H, '#4c1d95', 8, true);
        }
        y += ROW_H;

        for (const shop of allShops) {
          if (y + ROW_H > PAGE_H - MARGIN - 25) {
            doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
            y = MARGIN;
            drawPageHeader();
          }
          fillRect(MARGIN, y, usableW, ROW_H, '#ffffff');
          drawCellBorder(MARGIN, y, NAME_COL, ROW_H, '#cbd5e1', 0.5);
          cellText(shop.name, MARGIN + 4, y, NAME_COL - 6, ROW_H, '#0f172a', 8.5, true, 'left');
          for (let i = 0; i < 7; i++) {
            const x = MARGIN + NAME_COL + i * DAY_COL;
            drawCellBorder(x, y, DAY_COL, ROW_H, '#cbd5e1', 0.5);
            const resolved = resolveFloatingDayDisplay(emp._id, weekDates[i].iso, employeeDayAssignments, cellMap, shopsById, allShops);
            const isAtThisShop = resolved.status !== 'OFF' && String(resolved.shopId) === String(id(shop._id));
            const isAtOtherShop = resolved.status !== 'OFF' && !isAtThisShop;
            if (isAtThisShop) {
              const label = resolved.note || 'Available';
              const availFontSize = label.length > 20 ? 6.5 : (label.length > 13 ? 7.5 : 8.5);
              cellText(label, x, y, DAY_COL, ROW_H, '#0f172a', availFontSize, label === 'Available', 'center');
            } else if (isAtOtherShop) {
              const cx = x + DAY_COL / 2;
              const cy = y + ROW_H / 2;
              const pts = [];
              for (let k = 0; k < 10; k++) {
                const r = k % 2 === 0 ? 4.5 : 1.9;
                const angle = (Math.PI / 5) * k - Math.PI / 2;
                pts.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
              }
              doc.polygon(...pts).fillColor('#d97706').fill();
            } else {
              drawPill(x, y, DAY_COL, ROW_H, '#fee2e2', 'OFF', '#dc2626', 8.5, true);
            }
          }
          y += ROW_H;
        }
        y += 8;
      }
    }

    const GRAND_H = 18;
    if (y + GRAND_H > PAGE_H - MARGIN - 20) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
      y = MARGIN;
      drawPageHeader();
    }
    fillRect(MARGIN, y, NAME_COL, GRAND_H, '#f1f5f9');
    drawCellBorder(MARGIN, y, NAME_COL, GRAND_H, '#94a3b8', 0.6);
    cellText('Grand Total', MARGIN + 4, y, NAME_COL - 6, GRAND_H, '#0f172a', 9, true, 'left');
    for (let i = 0; i < 7; i++) {
      const x = MARGIN + NAME_COL + i * DAY_COL;
      fillRect(x, y, DAY_COL, GRAND_H, '#f1f5f9');
      drawCellBorder(x, y, DAY_COL, GRAND_H, '#94a3b8', 0.6);
      cellText(String(grandTotals[i]), x, y, DAY_COL, GRAND_H, '#0f172a', 9.5, true, 'center');
    }
    y += GRAND_H + 8;

    // Footer
    const footerY = PAGE_H - MARGIN - 10;
    doc.font('Helvetica').fontSize(7).fillColor('#94a3b8')
       .text(`Generated by PIXX ROTA  ·  ${new Date().toLocaleDateString('en-GB')}`, MARGIN, footerY, { width: usableW, align: 'center' });

    await logAction({
      user: req.user,
      action: 'ROTA_EXPORTED',
      recordType: 'WeeklyRota',
      details: `Exported rota for ${weekStart} as PDF (Multi-Shop Sheet).`,
      req
    });

    doc.end();
    return undefined;
  } catch (error) { return handleError(res, error); }
};

      function makePdfBuffer(draw) {
        return new Promise((resolve, reject) => {
          const doc = new PDFDocument({ margin: 32, size: 'A4', layout: 'landscape' });
          const chunks = [];
          doc.on('data', chunk => chunks.push(chunk));
          doc.once('error', reject);
          doc.once('end', () => resolve(Buffer.concat(chunks)));
          draw(doc);
          doc.end();
        });
      }

      function safePdfFilename(value) {
        return String(value || 'worker')
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-zA-Z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 80) || 'worker';
      }

      function drawDetailPdfHeader(doc, title, subtitle, week) {
        const left = 32;
        const right = 810;
        doc.roundedRect(left, 20, right - left, 46, 4).fillAndStroke('#f8fafc', '#cbd5e1');
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(14).text(title, left + 12, 28, { width: right - left - 24 });
        doc.fillColor('#475569').font('Helvetica').fontSize(8.5).text(subtitle, left + 12, 46, { width: right - left - 24 });
        doc.fillColor('#334155').font('Helvetica-Bold').fontSize(9)
          .text(`Week: ${week.weekStart} to ${week.weekEnd}`, left, 74, { width: right - left });
      }

      function formatRotaDate(isoDate) {
        return new Intl.DateTimeFormat('en-GB', {
          day: '2-digit',
          month: 'short',
          timeZone: 'UTC'
        }).format(new Date(`${isoDate}T00:00:00.000Z`));
      }

      function assignmentScheduleByEmployeeDate(assignments, shopsById) {
        const schedules = new Map();
        assignments.forEach(assignment => {
          const employeeId = id(assignment.employeeId);
          const dateKey = String(assignment.dateKey).slice(0, 10);
          const key = `${employeeId}:${dateKey}`;
          const records = schedules.get(key) || { off: false, working: new Map() };
          if (assignment.status === 'OFF') {
            records.off = true;
          } else {
            const shopId = getActualShopId(assignment);
            const shopAssignments = records.working.get(shopId) || [];
            shopAssignments.push(assignment);
            records.working.set(shopId, shopAssignments);
          }
          schedules.set(key, records);
        });

        return { schedules, shopsById };
      }

      exports.exportIndividualPdfs = async (req, res) => {
        try {
          const week = getWeek(req.params.weekStart);
          const rota = await WeeklyRota.findOne({ weekStart: week.weekStart }).lean();
          if (!rota) throw new RotaError(404, 'No rota exists for this week.');

          const assignments = rota.assignments || [];
          const shopIds = [...new Set([
            ...(rota.shopRoster || []).map(roster => id(roster.shopId)),
            ...assignments.map(assignment => id(assignment.shopId))
          ])];
          const employeeIds = [...new Set([
            ...(rota.shopRoster || []).flatMap(roster => (roster.employeeIds || []).map(id)),
            ...assignments.map(assignment => id(assignment.employeeId))
          ])];
          const [shops, employees, allShopSchedules] = await Promise.all([
            shopIds.length ? Shop.find({ _id: { $in: shopIds } }).select('name').lean() : [],
            employeeIds.length ? Employee.find({ _id: { $in: employeeIds } }).select('name employeeId').lean() : [],
            ShopSchedule.find({ isActive: true }).lean()
          ]);
          const shopsById = new Map(shops.map(shop => [id(shop._id), shop]));
          const employeesById = new Map(employees.map(employee => [id(employee._id), employee]));
          if (shopsById.size !== shopIds.length || employeesById.size !== employeeIds.length) {
            throw new RotaError(400, 'The rota references a shop or worker that no longer exists.');
          }

          const rosterByShop = new Map();
          (rota.shopRoster || []).forEach(roster => {
            const shopId = id(roster.shopId);
            rosterByShop.set(shopId, new Set((roster.employeeIds || []).map(id)));
          });
          assignments.forEach(assignment => {
            const homeShopId = id(assignment.homeShopId || assignment.shopId);
            if (!rosterByShop.has(homeShopId)) rosterByShop.set(homeShopId, new Set());
            rosterByShop.get(homeShopId).add(id(assignment.employeeId));
          });

          const { schedules } = assignmentScheduleByEmployeeDate(assignments, shopsById);
          const weekDates = Array.from({ length: 7 }, (_, index) => {
            const date = new Date(`${week.weekStart}T12:00:00.000Z`);
            date.setUTCDate(date.getUTCDate() + index);
            return date.toISOString().slice(0, 10);
          });
          const shopIdsToExport = [...new Set([
            ...rosterByShop.keys(),
            ...assignments.filter(assignment => assignment.status !== 'OFF')
              .map(assignment => getActualShopId(assignment))
          ])].filter(shopId => shopsById.has(shopId)).sort((a, b) =>
            shopsById.get(a).name.localeCompare(shopsById.get(b).name)
          );

          const pdfFiles = [];
          for (const shopId of shopIdsToExport) {
            const shop = shopsById.get(shopId);
            const workerIds = new Set(rosterByShop.get(shopId) || []);
            assignments.forEach(assignment => {
              if (assignment.status !== 'OFF' && getActualShopId(assignment) === shopId) {
                workerIds.add(id(assignment.employeeId));
              }
            });
            const shopWorkers = [...workerIds]
              .map(employeeId => employeesById.get(employeeId))
              .filter(Boolean)
              .filter(employee => !isFloatingArslan(employee.name))
              .filter(employee => weekDates.some(dateKey => {
                const schedule = schedules.get(`${id(employee._id)}:${dateKey}`);
                const workingShopIds = [...(schedule?.working.keys() || [])];
                return workingShopIds.includes(shopId) || (!workingShopIds.length && !schedule?.off);
              }))
              .sort((a, b) => a.name.localeCompare(b.name));
            const pdf = await makePdfBuffer(doc => {
              drawDetailPdfHeader(doc, `${shop.name} — Weekly Rota`, 'Workers assigned to this shop and their daily status', week);
              const shopPalette = getShopPalette(shop.name);
              let y = 108;
              const nameWidth = 150;
              const dayWidth = (778 - nameWidth) / 7;
              const headerHeight = 28;
              const rowHeight = 25;
              const drawTableHeader = () => {
                doc.rect(32, y, 778, headerHeight).fill('#f1f5f9');
                const columnWidths = [nameWidth, ...Array(7).fill(dayWidth)];
                let columnX = 32;
                columnWidths.forEach(width => {
                  doc.rect(columnX, y, width, headerHeight).strokeColor('#cbd5e1').lineWidth(0.8).stroke();
                  columnX += width;
                });
                doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5).text('WORKER', 38, y + 10, { width: nameWidth - 10 });
                weekDates.forEach((dateKey, index) => {
                  const dayName = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' })
                    .format(new Date(`${dateKey}T12:00:00.000Z`));
                  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5).text(`${dayName} ${formatRotaDate(dateKey)}`, 32 + nameWidth + index * dayWidth, y + 10, {
                    width: dayWidth, align: 'center', lineBreak: false
                  });
                });
                y += headerHeight;
              };
              drawTableHeader();
              shopWorkers.forEach(employee => {
                if (y + rowHeight > 555) {
                  doc.addPage({ margin: 32, size: 'A4', layout: 'landscape' });
                  drawDetailPdfHeader(doc, `${shop.name} — Weekly Rota`, 'Workers assigned to this shop and their daily status', week);
                  y = 108;
                  drawTableHeader();
                }
                doc.rect(32, y, 778, rowHeight).fill(shopPalette.pdfHex);
                let columnX = 32;
                [nameWidth, ...Array(7).fill(dayWidth)].forEach(width => {
                  doc.rect(columnX, y, width, rowHeight).strokeColor('#cbd5e1').lineWidth(0.8).stroke();
                  columnX += width;
                });
                doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9)
                  .text(employee.name, 38, y + 8, { width: nameWidth - 10, lineBreak: false });
                weekDates.forEach((dateKey, index) => {
                  const schedule = schedules.get(`${id(employee._id)}:${dateKey}`);
                  const workingShopIds = [...(schedule?.working.keys() || [])];
                  let label = 'Available';
                  let subLabel = '';
                  let status = 'AVAILABLE';
                  if (workingShopIds.includes(shopId)) {
                    const dayAssignment = schedule.working.get(shopId)[0];
                    const definedTimes = getShopShiftTimes(shopId, dateKey, allShopSchedules, employee.name);
                    let sStart = dayAssignment.startTime;
                    let sEnd = dayAssignment.endTime;
                    if (dayAssignment.status !== 'CUSTOM' || (sStart === '09:00' && sEnd === '17:00') || !sStart || !sEnd) {
                      sStart = definedTimes.startTime;
                      sEnd = definedTimes.endTime;
                    }
                    const fStart = formatTime12Hour(sStart);
                    const fEnd = formatTime12Hour(sEnd);

                    if (dayAssignment.status === 'CUSTOM' && dayAssignment.note) {
                      label = dayAssignment.note;
                      status = 'CUSTOM';
                    } else {
                      label = 'Available';
                      subLabel = `${fStart} – ${fEnd}`;
                      status = dayAssignment.status === 'CUSTOM' ? 'CUSTOM' : 'AVAILABLE';
                    }
                  } else if (workingShopIds.length) {
                    label = workingShopIds.map(otherShopId => shopsById.get(otherShopId)?.name || 'Other shop').join(', ');
                    status = 'LOANED';
                  } else if (schedule?.off) {
                    label = 'OFF';
                    status = 'OFF';
                  }

                  if (subLabel) {
                    doc.fillColor(getRotaStatusTextColor(status)).font('Helvetica-Bold').fontSize(8)
                      .text(label, 32 + nameWidth + index * dayWidth + 2, y + 4, { width: dayWidth - 4, align: 'center', lineBreak: false });
                    doc.fillColor('#475569').font('Helvetica').fontSize(7.5)
                      .text(subLabel, 32 + nameWidth + index * dayWidth + 2, y + 14, { width: dayWidth - 4, align: 'center', lineBreak: false });
                  } else {
                    doc.fillColor(getRotaStatusTextColor(status)).font('Helvetica-Bold').fontSize(8.5)
                      .text(label, 32 + nameWidth + index * dayWidth + 2, y + 8, { width: dayWidth - 4, align: 'center', lineBreak: false });
                  }
                });
                y += rowHeight;
              });
              if (shopWorkers.length === 0) {
                doc.fillColor('#64748b').font('Helvetica').fontSize(9).text('No workers are assigned to this shop for this week.', 38, y + 12);
              }
            });
            pdfFiles.push({ name: `Shops/${safePdfFilename(shop.name)}_${week.weekStart}.pdf`, buffer: pdf });
          }

          const workersToExport = [...employeesById.values()].sort((a, b) => a.name.localeCompare(b.name));
          for (const employee of workersToExport) {
            const pdf = await makePdfBuffer(doc => {
              drawDetailPdfHeader(doc, `${employee.name} — Weekly Rota`, 'Your work location for each day', week);
              const left = 60;
              let y = 112;
              doc.rect(left, y, 720, 26).fill('#f1f5f9');
              const workerColumnWidths = [160, 200, 360];
              let columnX = left;
              workerColumnWidths.forEach(width => {
                doc.rect(columnX, y, width, 26).strokeColor('#cbd5e1').lineWidth(0.8).stroke();
                columnX += width;
              });
              doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5)
                .text('DAY', left + 14, y + 9, { width: 140 })
                .text('DATE', left + 160 + 14, y + 9, { width: 180 })
                .text('SHOP / LOCATION', left + 360 + 14, y + 9, { width: 330 });
              y += 26;
              weekDates.forEach((dateKey, index) => {
                const schedule = schedules.get(`${id(employee._id)}:${dateKey}`);
                const workingShopIds = [...(schedule?.working.keys() || [])];
                let location = 'Not assigned';
                let status = 'NOT_ASSIGNED';
                if (workingShopIds.length) {
                  location = workingShopIds.map(shopId => {
                    const shopName = shopsById.get(shopId)?.name || 'Other shop';
                    return schedule.working.get(shopId).some(isHalfDayAssignment) ? `${shopName} (Half Day)` : shopName;
                  }).join(', ');
                  const dayAssignment = schedule.working.get(workingShopIds[0])[0];
                  status = dayAssignment.status === 'CUSTOM' ? 'CUSTOM' : 'AVAILABLE';
                  if (workingShopIds.length > 1) status = 'CUSTOM';
                } else if (schedule?.off) {
                  location = 'OFF';
                  status = 'OFF';
                }
                doc.rect(left, y, 720, 38).fill(index % 2 ? '#f8fafc' : '#ffffff');
                columnX = left;
                workerColumnWidths.forEach(width => {
                  doc.rect(columnX, y, width, 38).strokeColor('#cbd5e1').lineWidth(0.8).stroke();
                  columnX += width;
                });
                const dayName = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' })
                  .format(new Date(`${dateKey}T12:00:00.000Z`));
                doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5).text(dayName, left + 14, y + 14, { width: 140 });
                doc.font('Helvetica').fontSize(8.5).text(formatRotaDate(dateKey), left + 160 + 14, y + 14, { width: 180 });
                doc.fillColor(getRotaStatusTextColor(status)).font('Helvetica-Bold').fontSize(8.5).text(location, left + 360 + 14, y + 14, { width: 330, lineBreak: false });
                y += 38;
              });
            });
            pdfFiles.push({
              name: `Workers/${safePdfFilename(employee.name)}_${safePdfFilename(employee.employeeId)}_${week.weekStart}.pdf`,
              buffer: pdf
            });
          }

          await logAction({
            user: req.user,
            action: 'ROTA_EXPORTED',
            recordType: 'WeeklyRota',
            details: `Exported ${pdfFiles.length} individual shop and worker PDFs for ${week.weekStart}.`,
            req
          });

          const zip = archiver('zip', { zlib: { level: 6 } });
          const chunks = [];
          const zipBufferPromise = new Promise((resolve, reject) => {
            zip.on('data', chunk => chunks.push(chunk));
            zip.once('error', reject);
            zip.once('end', () => resolve(Buffer.concat(chunks)));
          });
          pdfFiles.forEach(file => zip.append(file.buffer, { name: file.name }));
          await zip.finalize();
          const zipBuffer = await zipBufferPromise;
          res.setHeader('Content-Type', 'application/zip');
          res.setHeader('Content-Length', zipBuffer.length);
          res.setHeader('Content-Disposition', `attachment; filename="Weekly_Rota_Individual_PDFs_${week.weekStart}.zip"`);
          return res.status(200).send(zipBuffer);
        } catch (error) {
          return handleError(res, error);
        }
      };

exports.generateWithAI = async (req, res) => {
  try {
    const method = req.body.method;
    if (!['AI_TEXT', 'AI_VOICE'].includes(method)) throw new RotaError(400, 'method must be AI_TEXT or AI_VOICE.');
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 5000) throw new RotaError(400, 'text must contain 1 to 5000 characters.');
    const apiKey = process.env.ROTA_AI_API_KEY;
    if (!apiKey) throw new RotaError(503, 'Rota AI is not configured. Set ROTA_AI_API_KEY to enable generation.');
    if (typeof fetch !== 'function') throw new RotaError(503, 'Rota AI is unavailable on this server runtime.');

    const week = getWeek(req.params.weekStart);
    const [employees, shops, schedules, availability, existingRota] = await Promise.all([
      Employee.find({ employmentStatus: 'Active' }).select('name employeeId').sort({ name: 1, _id: 1 }).lean(),
      Shop.find({ status: 'Active', isActive: true }).select('name code').sort({ name: 1, _id: 1 }).lean(),
      ShopSchedule.find({ isActive: true }).lean(),
      RotaAvailability.find({ dateKey: { $gte: week.weekStart, $lte: week.weekEnd }, confirmed: true }).lean(),
      WeeklyRota.findOne({ weekStart: week.weekStart }).select('assignments staffingTargets status').lean()
    ]);
    if (existingRota?.status === 'ARCHIVED') throw new RotaError(409, 'This rota has been archived and cannot be regenerated.');
    const aiContext = createAiRosterContext(employees, shops, text);
    const prompt = [
      'Create a weekly employee rota from the provided text. Return only valid JSON with assignments and staffingTargets arrays.',
      'Each assignment must contain workerKey and shopKey chosen only from the supplied lists, dateKey (YYYY-MM-DD), startTime, endTime, and optional locked boolean.',
      'Each staffingTargets item must contain dateKey, shopKey, targetWorkers. Never invent keys, dates, employees, or shops.',
      `Selected week: ${week.weekStart} through ${week.weekEnd}.`,
      `User instruction with known employee names/IDs replaced by worker keys: ${aiContext.sanitizedInstruction}`,
      `Active employee keys: ${JSON.stringify(aiContext.employeeOptions)}`,
      `Active shops: ${JSON.stringify(aiContext.shopOptions)}`,
      `Shop schedules: ${JSON.stringify(schedules.map(s => ({ shopKey: aiContext.shopOptions.find(shop => aiContext.shopIds.get(shop.shopKey) === id(s.shop))?.shopKey || null, dayOfWeek: s.dayOfWeek, openingTime: s.openingTime, closingTime: s.closingTime })))}`,
      `Confirmed availability: ${JSON.stringify(availability.map(a => ({ workerKey: aiContext.employeeOptions.find(worker => aiContext.employeeIds.get(worker.workerKey) === id(a.employeeId))?.workerKey || null, dateKey: a.dateKey, status: a.status, intervals: a.intervals })))}`,
      `Assignments marked locked that must be preserved exactly: ${JSON.stringify((existingRota?.assignments || []).filter(a => a.locked).map(a => ({
        workerKey: aiContext.employeeOptions.find(worker => aiContext.employeeIds.get(worker.workerKey) === id(a.employeeId))?.workerKey || null,
        shopKey: aiContext.shopOptions.find(shop => aiContext.shopIds.get(shop.shopKey) === id(a.shopId))?.shopKey || null,
        dateKey: a.dateKey, startTime: a.startTime, endTime: a.endTime, locked: true
      })))}`,
      'Output example: {"assignments":[...],"staffingTargets":[]}'
    ].join('\n');
    const configuredBaseUrl = process.env.ROTA_AI_BASE_URL || 'https://api.openai.com/v1';
    let baseUrl;
    try {
      const providerUrl = new URL(configuredBaseUrl);
      if (providerUrl.protocol !== 'https:') throw new Error('HTTPS is required.');
      baseUrl = providerUrl.toString().replace(/\/+$/, '');
    } catch {
      throw new RotaError(503, 'Rota AI provider URL must be a valid HTTPS URL.');
    }
    let response;
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: process.env.ROTA_AI_MODEL || 'gpt-4o-mini',
          temperature: 0.2,
          messages: [{ role: 'system', content: 'You generate scheduling proposals and must follow the requested JSON schema.' }, { role: 'user', content: prompt }]
        }),
        signal: AbortSignal.timeout(30000)
      });
    } catch {
      throw new RotaError(502, 'Rota AI provider could not be reached.');
    }
    if (!response.ok) throw new RotaError(502, `Rota AI provider returned status ${response.status}.`);
    const providerResult = await response.json();
    const raw = providerResult?.choices?.[0]?.message?.content;
    if (typeof raw !== 'string') throw new RotaError(502, 'Rota AI provider returned an invalid response.');
    let generated;
    try {
      generated = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch {
      throw new RotaError(502, 'Rota AI provider did not return valid JSON.');
    }
    if (!Array.isArray(generated.assignments)) throw new RotaError(502, 'Rota AI provider returned no assignment list.');
    let resolvedAssignments;
    let resolvedTargets;
    try {
      resolvedAssignments = resolveAiAssignments(generated.assignments, aiContext);
      resolvedTargets = (generated.staffingTargets || []).map(target => {
        const shopId = aiContext.shopIds.get(target?.shopKey);
        if (!shopId) throw new Error('AI output referenced an unknown shop.');
        return { shopId, dateKey: target.dateKey, targetWorkers: target.targetWorkers };
      });
    } catch {
      throw new RotaError(502, 'Rota AI provider returned an unknown employee or shop reference.');
    }
    const lockedAssignments = (existingRota?.assignments || []).filter(assignment => assignment.locked);
    const lockedKeys = new Set(lockedAssignments.map(assignment => `${id(assignment.employeeId)}:${assignment.dateKey}`));
    await logAction({
      user: req.user,
      action: 'ROTA_AI_DRAFT_GENERATED',
      recordType: 'WeeklyRota',
      details: `Generated an unpublished ${method} rota proposal for ${week.weekStart}.`,
      req
    });
    return await persistDraft(req, res, {
      assignments: [
        ...resolvedAssignments.filter(assignment => !lockedKeys.has(`${id(assignment.employeeId)}:${assignment.dateKey}`)),
        ...lockedAssignments.map(assignment => ({
          employeeId: assignment.employeeId,
          shopId: assignment.shopId,
          dateKey: assignment.dateKey,
          startTime: assignment.startTime,
          endTime: assignment.endTime,
          locked: true
        }))
      ],
      staffingTargets: resolvedTargets.length ? resolvedTargets : existingRota?.staffingTargets || [],
      instructionText: text,
      revisePublished: req.body.revisePublished === true
    }, method);
  } catch (error) {
    if (error.message?.includes('weekStart')) return handleError(res, new RotaError(400, error.message));
    return handleError(res, error);
  }
};
