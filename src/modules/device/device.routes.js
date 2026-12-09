const express = require('express');
const { randomUUID } = require('crypto');
const { authenticate, requireRole } = require('../../middleware/auth.middleware');
const { executeHasura } = require('../../config/hasura');
const { query: dbQuery } = require('../../config/db');
const { sendSuccess } = require('../../utils/response');
const { createHttpError } = require('../../utils/httpError');
const { createAuditLog } = require('../../shared/audit.service');
const { validateDevicePortPayload } = require('./connectivity.validation');
const { parseSplitterRatioPorts } = require('../../utils/splitterRatio');
const {
  findActiveConnection,
  findOntIdlePort,
  validateOdpOntPair,
  createDropConnection,
  updatePortDirect,
  syncDeviceCoreUsage,
  deleteConnection,
  reassignFrontOdp,
} = require('./odp-ont-connection.service');
const {
  evaluateDeviceLinkBudget,
  loadEstimateForDevice,
  normalizeEstimateInput,
  loadDeviceContext,
} = require('./link-budget.service');

const {
  loadDeviceById,
  loadPortById,
  syncDevicePortUsage,
  getRegionalTopologyScope,
  assertTopologyRegionAccess,
  loadDevicePortTemplate,
  loadDevicePortsByDeviceId
} = require('../resource/resource.routes');

const deviceRouter = express.Router();

// 1. POST /devices/:id/ports — Create Port Manual
deviceRouter.post('/devices/:id/ports', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const deviceId = req.params.id;
    const device = await loadDeviceById(deviceId);
    if (!device) throw createHttpError(404, 'Device not found');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, device.region_id, 'You do not have access to this device region');

    const body = req.body || {};
    const payload = {
      region_id: device.region_id,
      device_id: deviceId,
      ...body,
    };

    validateDevicePortPayload(payload, 'create');

    const portId = randomUUID();
    const mutation = `
      mutation InsertDevicePort($object: device_ports_insert_input!) {
        inserted: insert_device_ports_one(object: $object) {
          id
          port_id
          region_id
          device_id
          port_index
          port_label
          port_type
          direction
          status
          speed_profile
          core_capacity
          core_used
          splitter_ratio
          splitter_profile_id
          splitter_role
          customer_id
          ont_device_id
          occupied_at
          is_active
          notes
          created_at
        }
      }
    `;

    const result = await executeHasura(mutation, {
      object: {
        id: portId,
        region_id: payload.region_id,
        device_id: payload.device_id,
        port_index: Number(payload.port_index),
        port_label: payload.port_label || `Port ${payload.port_index}`,
        port_type: payload.port_type || 'distribution',
        direction: payload.direction || 'out',
        status: payload.status || 'idle',
        speed_profile: payload.speed_profile || null,
        core_capacity: payload.core_capacity != null ? Number(payload.core_capacity) : 0,
        core_used: payload.core_used != null ? Number(payload.core_used) : 0,
        splitter_ratio: payload.splitter_ratio || null,
        splitter_profile_id: payload.splitter_profile_id || null,
        splitter_role: payload.splitter_role || null,
        customer_id: payload.customer_id || null,
        ont_device_id: payload.ont_device_id || null,
        occupied_at: payload.occupied_at || null,
        is_active: payload.is_active !== false,
        notes: payload.notes || null,
      },
    });

    const inserted = result.inserted;
    if (!inserted) throw createHttpError(500, 'Failed to create device port');

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'create:device-ports',
      entityType: 'device_ports',
      entityId: inserted.id,
      beforeData: null,
      afterData: inserted,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    await syncDevicePortUsage(deviceId);

    return sendSuccess(res, inserted, 'Device port created successfully', 201);
  } catch (error) {
    return next(error);
  }
});

// 2. PATCH /device-ports/:id — Update Port Metadata
deviceRouter.patch('/device-ports/:id', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const portId = req.params.id;
    const port = await loadPortById(portId);
    if (!port) throw createHttpError(404, 'Device port not found');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, port.region_id, 'You do not have access to this port region');

    const body = req.body || {};
    validateDevicePortPayload(body, 'update');

    const allowedFields = [
      'port_index', 'port_label', 'port_type', 'direction', 'status',
      'speed_profile', 'core_capacity', 'core_used', 'splitter_ratio',
      'splitter_profile_id', 'splitter_role', 'customer_id', 'ont_device_id',
      'occupied_at', 'is_active', 'notes'
    ];

    const patch = {};
    for (const field of allowedFields) {
      if (field in body) {
        if (['port_index', 'core_capacity', 'core_used'].includes(field)) {
          patch[field] = body[field] != null && body[field] !== '' ? Number(body[field]) : null;
        } else if (field === 'is_active') {
          patch[field] = body[field] === true || String(body[field]).toLowerCase() === 'true';
        } else {
          patch[field] = body[field] != null && body[field] !== '' ? String(body[field]).trim() : null;
        }
      }
    }

    if (!Object.keys(patch).length) {
      throw createHttpError(400, 'No valid fields provided for update');
    }

    const mutation = `
      mutation UpdateDevicePort($id: uuid!, $patch: device_ports_set_input!) {
        updated: update_device_ports_by_pk(pk_columns: { id: $id }, _set: $patch) {
          id
          port_id
          region_id
          device_id
          port_index
          port_label
          port_type
          direction
          status
          speed_profile
          core_capacity
          core_used
          splitter_ratio
          splitter_profile_id
          splitter_role
          customer_id
          ont_device_id
          occupied_at
          is_active
          notes
          updated_at
        }
      }
    `;

    const result = await executeHasura(mutation, { id: portId, patch });
    const updated = result.updated;
    if (!updated) throw createHttpError(500, 'Failed to update device port');

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'update:device-ports',
      entityType: 'device_ports',
      entityId: portId,
      beforeData: port,
      afterData: updated,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    await syncDevicePortUsage(port.device_id);

    return sendSuccess(res, updated, 'Device port updated successfully');
  } catch (error) {
    return next(error);
  }
});

// 3. DELETE /device-ports/:id — Soft Delete Port
deviceRouter.delete('/device-ports/:id', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const portId = req.params.id;
    const port = await loadPortById(portId);
    if (!port) throw createHttpError(404, 'Device port not found');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, port.region_id, 'You do not have access to this port region');

    const now = new Date().toISOString();
    const mutation = `
      mutation SoftDeleteDevicePort($id: uuid!, $set: device_ports_set_input!) {
        updated: update_device_ports_by_pk(pk_columns: { id: $id }, _set: $set) {
          id
          port_id
          device_id
          deleted_at
        }
      }
    `;

    const result = await executeHasura(mutation, {
      id: portId,
      set: {
        deleted_at: now,
        deleted_by_user_id: req.auth.appUser.id,
        is_active: false,
      },
    });

    const deleted = result.updated;
    if (!deleted) throw createHttpError(500, 'Failed to delete device port');

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'delete:device-ports',
      entityType: 'device_ports',
      entityId: portId,
      beforeData: port,
      afterData: deleted,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    await syncDevicePortUsage(port.device_id);

    return sendSuccess(res, deleted, 'Device port deleted successfully');
  } catch (error) {
    return next(error);
  }
});

// 4. POST /devices/:id/provision-ports — Provision Ports from Template
deviceRouter.post('/devices/:id/provision-ports', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const device = await loadDeviceById(req.params.id);
    if (!device) throw createHttpError(404, 'Device not found');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, device.region_id, 'You do not have access to this device region');

    const profileName = String(req.body?.profile_name || 'default').trim() || 'default';
    const dryRun = String(req.body?.dry_run || '').toLowerCase() === 'true';

    const template = await loadDevicePortTemplate(device.device_type_key, profileName);
    if (!template) {
      throw createHttpError(404, `No active port template found for ${device.device_type_key} (${profileName})`);
    }

    const existingPorts = await loadDevicePortsByDeviceId(device.id);
    const existingIndexes = new Set(existingPorts.map((item) => Number(item.port_index)));

    const requestedTotalPorts = Number(device.total_ports);
    const totalPorts = Number.isInteger(requestedTotalPorts) && requestedTotalPorts > 0
      ? requestedTotalPorts
      : (Number(template.total_ports) || 0);
    const splitterPortCount = parseSplitterRatioPorts(device.splitter_ratio);
    if (String(device.device_type_key || '').toUpperCase() === 'ODP' && device.splitter_ratio) {
      if (!splitterPortCount) {
        throw createHttpError(400, 'ODP splitter_ratio must use format 1:8, 1:16, or 1/16 before provisioning ports');
      }
      if (totalPorts !== splitterPortCount) {
        throw createHttpError(400, 'ODP total_ports must match splitter_ratio output capacity before provisioning ports');
      }
    }
    const startPortIndex = Number(template.start_port_index) || 1;

    const missingIndexes = [];
    for (let i = 0; i < totalPorts; i += 1) {
      const portIndex = startPortIndex + i;
      if (!existingIndexes.has(portIndex)) {
        missingIndexes.push(portIndex);
      }
    }

    if (dryRun) {
      return sendSuccess(
        res,
        {
          device_id: device.id,
          template_id: template.id,
          profile_name: template.profile_name,
          total_ports_to_ensure: totalPorts,
          already_exists_count: existingPorts.length,
          missing_indexes_to_create: missingIndexes,
        },
        'Port provisioning dry-run completed',
      );
    }

    if (!missingIndexes.length) {
      return sendSuccess(
        res,
        {
          device_id: device.id,
          template_id: template.id,
          profile_name: template.profile_name,
          total_ports_to_ensure: totalPorts,
          created_count: 0,
        },
        'All ports already provisioned',
      );
    }

    const objects = missingIndexes.map((portIndex) => {
      const portId = randomUUID();
      return {
        id: portId,
        device_id: device.id,
        region_id: device.region_id,
        port_index: portIndex,
        port_label: `${template.profile_name.toUpperCase()}-${portIndex}`,
        port_type: template.default_port_type || 'distribution',
        direction: template.default_direction || 'out',
        status: 'idle',
        speed_profile: template.default_speed_profile || null,
        core_capacity: Number(template.default_core_capacity) || 0,
        core_used: 0,
        is_active: true,
      };
    });

    const mutation = `
      mutation ProvisionDevicePorts($objects: [device_ports_insert_input!]!) {
        inserted: insert_device_ports(objects: $objects) {
          affected_rows
        }
      }
    `;

    const mutationResult = await executeHasura(mutation, { objects });
    const createdCount = mutationResult.inserted?.affected_rows || 0;

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'provision:device-ports',
      entityType: 'devices',
      entityId: device.id,
      beforeData: { existing_count: existingPorts.length },
      afterData: { created_count: createdCount, total_ports: totalPorts },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    await syncDevicePortUsage(device.id);

    return sendSuccess(
      res,
      {
        device_id: device.id,
        template_id: template.id,
        profile_name: template.profile_name,
        total_ports_to_ensure: totalPorts,
        created_count: createdCount,
      },
      'Ports provisioned successfully from template',
    );
  } catch (error) {
    return next(error);
  }
});



// 5. POST /devices/:id/link-budget/calculate — Calculate link budget
deviceRouter.post('/devices/:id/link-budget/calculate', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const device = await loadDeviceById(req.params.id);
    if (!device) throw createHttpError(404, 'Device not found');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, device.region_id, 'You do not have access to this device region');

    const body = req.body || {};
    const segments = Array.isArray(body.segments) ? body.segments : [];
    const splitterProfileIds = Array.isArray(body.splitter_profile_ids) ? body.splitter_profile_ids : [];
    const splitterRatios = Array.isArray(body.splitter_ratios) ? body.splitter_ratios : [];
    const gponClass = body.gpon_class || null;
    const engineeringMarginOverride = body.engineering_margin_db ?? null;
    const measuredLossDb = body.measured_loss_db ?? null;

    const evaluation = await evaluateDeviceLinkBudget({
      device,
      splitterProfileIds,
      splitterRatios,
      segments,
      gponClass,
      engineeringMarginOverride,
      measuredLossDb,
    });

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'calculate:link-budget',
      entityType: 'devices',
      entityId: device.id,
      beforeData: null,
      afterData: {
        ...evaluation,
        persisted: false,
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    return sendSuccess(res, evaluation, 'Link budget calculated successfully');
  } catch (error) {
    return next(error);
  }
});

// 6. GET /devices/:id/link-budget — Stored link budget estimate
deviceRouter.get('/devices/:id/link-budget', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const device = await loadDeviceById(req.params.id);
    if (!device) throw createHttpError(404, 'Device not found');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, device.region_id, 'You do not have access to this device region');

    const estimate = await loadEstimateForDevice(device.id);
    const context = await loadDeviceContext(device.id);

    return sendSuccess(res, {
      device: {
        id: device.id,
        device_id: device.device_id,
        device_name: device.device_name,
        device_type_key: device.device_type_key,
        region_id: device.region_id,
      },
      context: context ? { device_type_key: context.device_type_key, region_id: context.region_id } : null,
      estimate: estimate || null,
    }, 'Link budget estimate fetched successfully');
  } catch (error) {
    return next(error);
  }
});

// 7. PUT /devices/:id/link-budget — Upsert link budget estimate
deviceRouter.put('/devices/:id/link-budget', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const device = await loadDeviceById(req.params.id);
    if (!device) throw createHttpError(404, 'Device not found');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, device.region_id, 'You do not have access to this device region');

    const normalized = normalizeEstimateInput(req.body || {});
    const existing = await loadEstimateForDevice(device.id);

    const object = {
      device_id: device.id,
      region_id: device.region_id,
      ...normalized,
      notes: normalized.notes != null ? normalized.notes : existing?.notes || null,
      engineering_margin_db: normalized.engineering_margin_db != null
        ? normalized.engineering_margin_db
        : existing?.engineering_margin_db ?? 3.0,
      warnings: normalized.warnings != null
        ? normalized.warnings
        : (Array.isArray(existing?.warnings) ? existing.warnings : []),
      updated_by_user_id: req.auth.appUser.id,
      updated_at: new Date().toISOString(),
    };

    let result;
    if (existing) {
      result = await executeHasura(`
        mutation UpdateLinkBudgetEstimate($id: uuid!, $set: link_budget_estimates_set_input!) {
          item: update_link_budget_estimates_by_pk(pk_columns: { id: $id }, _set: $set) {
            id
            estimate_id
            device_id
            region_id
            calculated_loss_db
            measured_loss_db
            ont_rx_power_dbm
            olt_tx_power_dbm
            engineering_margin_db
            measurement_date
            measurement_method
            evidence_attachment_id
            gpon_class
            gpon_budget_db
            warnings
            notes
            updated_at
          }
        }
      `, { id: existing.id, set: object });
    } else {
      result = await executeHasura(`
        mutation InsertLinkBudgetEstimate($object: link_budget_estimates_insert_input!) {
          item: insert_link_budget_estimates_one(object: $object) {
            id
            estimate_id
            device_id
            region_id
            calculated_loss_db
            measured_loss_db
            ont_rx_power_dbm
            olt_tx_power_dbm
            engineering_margin_db
            measurement_date
            measurement_method
            evidence_attachment_id
            gpon_class
            gpon_budget_db
            warnings
            notes
            updated_at
          }
        }
      `, { object: { ...object, id: randomUUID() } });
    }

    const upserted = result?.item;
    if (!upserted) throw createHttpError(500, 'Failed to persist link budget estimate');

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'upsert:link-budget',
      entityType: 'devices',
      entityId: device.id,
      beforeData: existing || null,
      afterData: upserted,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    return sendSuccess(res, upserted, 'Link budget estimate saved successfully');
  } catch (error) {
    return next(error);
  }
});

// ── POST /devices/:odpPortId/assign-ont — Assign ONT to ODP port via port_connections ──
deviceRouter.post('/devices/:odpPortId/assign-ont', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const odpPortId = req.params.odpPortId;
    const ontDeviceId = req.body?.ont_device_id ? String(req.body.ont_device_id) : '';
    const customerId = req.body?.customer_id ? String(req.body.customer_id) : null;

    if (!ontDeviceId) {
      throw createHttpError(400, 'ont_device_id is required');
    }

    const odpPort = await loadPortById(odpPortId);
    if (!odpPort) throw createHttpError(404, 'ODP port not found');
    if (odpPort.deleted_at) throw createHttpError(400, 'Cannot assign to deleted port');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, odpPort.region_id, 'You do not have access to this ODP port region');

    const [odpDevice, ontDevice] = await Promise.all([
      loadDeviceById(odpPort.device_id),
      loadDeviceById(ontDeviceId),
    ]);
    if (!odpDevice) throw createHttpError(404, 'ODP device not found');
    if (!ontDevice) throw createHttpError(404, 'ONT device not found');
    if (String(ontDevice.device_type_key || '').toUpperCase() !== 'ONT') {
      throw createHttpError(400, 'Target device must be ONT type');
    }

    const ontPort = await findOntIdlePort(ontDeviceId);
    if (!ontPort) {
      throw createHttpError(409, 'No idle port available on ONT device');
    }

    await validateOdpOntPair(odpPort, ontDevice, ontPort);

    if (customerId) {
      const occupied = await dbQuery(
        `SELECT port_id FROM public.device_ports
          WHERE customer_id = $1 AND id <> $2 AND is_active AND deleted_at IS NULL
          LIMIT 1`,
        [customerId, odpPort.id]
      );
      if (occupied.rows.length) {
        throw createHttpError(409, 'Customer is already assigned to another ODP port');
      }
    }

    const connId = randomUUID();
    const connection = await createDropConnection(odpPort, ontPort, connId);

    await updatePortDirect(odpPort.id, {
      status: 'used',
      ont_device_id: ontDeviceId,
      customer_id: customerId,
    });
    await updatePortDirect(ontPort.id, { status: 'used' });

    await syncDeviceCoreUsage(odpPort.device_id);

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'assign:odp-ont-connection',
      entityType: 'device_ports',
      entityId: odpPort.id,
      beforeData: { odp_port: odpPort, ont_device_id: null },
      afterData: { connection, ont_device_id: ontDeviceId, customer_id: customerId },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    return sendSuccess(res, { connection, odp_port_id: odpPort.id, ont_port_id: ontPort.id, ont_device_id: ontDeviceId }, 'ONT assigned to ODP port successfully', 201);
  } catch (error) {
    return next(error);
  }
});

// ── POST /devices/:odpPortId/disconnect-ont — Disconnect ONT from ODP port ──
deviceRouter.post('/devices/:odpPortId/disconnect-ont', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const odpPortId = req.params.odpPortId;

    const odpPort = await loadPortById(odpPortId);
    if (!odpPort) throw createHttpError(404, 'ODP port not found');
    if (odpPort.deleted_at) throw createHttpError(400, 'Cannot disconnect from deleted port');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, odpPort.region_id, 'You do not have access to this ODP port region');

    const connection = await findActiveConnection(odpPortId);
    if (!connection) {
      throw createHttpError(404, 'No active ONT connection found on this ODP port');
    }

    const ontPortId = connection.to_port_id;
    const ontDeviceId = odpPort.ont_device_id;

    await deleteConnection(connection.id);

    await updatePortDirect(odpPort.id, {
      status: 'idle',
      ont_device_id: null,
      customer_id: null,
    });
    await updatePortDirect(ontPortId, { status: 'idle' });

    await syncDeviceCoreUsage(odpPort.device_id);

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'disconnect:odp-ont-connection',
      entityType: 'device_ports',
      entityId: odpPort.id,
      beforeData: { connection, ont_device_id: ontDeviceId },
      afterData: { odp_port_status: 'idle', ont_device_id: null },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    return sendSuccess(res, { odp_port_id: odpPort.id, ont_port_id: ontPortId, ont_device_id: null }, 'ONT disconnected from ODP port successfully');
  } catch (error) {
    return next(error);
  }
});

// ── POST /devices/:odpPortId/release-customer — Release customer from ODP port, keep ONT ──
deviceRouter.post('/devices/:odpPortId/release-customer', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const odpPortId = req.params.odpPortId;
    const odpPort = await loadPortById(odpPortId);
    if (!odpPort) throw createHttpError(404, 'ODP port not found');
    if (odpPort.deleted_at) throw createHttpError(400, 'Cannot release from deleted port');
    if (!odpPort.customer_id) throw createHttpError(404, 'No customer assigned to this ODP port');

    const scope = getRegionalTopologyScope(req.auth);
    assertTopologyRegionAccess(scope, odpPort.region_id, 'You do not have access to this ODP port region');

    await updatePortDirect(odpPort.id, { customer_id: null });

    await createAuditLog({
      actorUserId: req.auth.appUser.id,
      actionName: 'release:odp-customer',
      entityType: 'device_ports',
      entityId: odpPort.id,
      beforeData: { customer_id: odpPort.customer_id, ont_device_id: odpPort.ont_device_id },
      afterData: { customer_id: null, ont_device_id: odpPort.ont_device_id },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    return sendSuccess(res, { odp_port_id: odpPort.id, customer_id: null }, 'Customer released from ODP port successfully');
  } catch (error) {
    return next(error);
  }
});

// ── POST /devices/:odpPortId/reassign-front — Reassign ODP front device (ODC/JC) ──
deviceRouter.post('/devices/:odpPortId/reassign-front', authenticate, requireRole('admin', 'user_region', 'user_all_region'), async (req, res, next) => {
  try {
    const odpPortId = req.params.odpPortId;
    const newFrontDeviceId = req.body?.new_front_device_id ? String(req.body.new_front_device_id) : '';
    const newFrontPortId = req.body?.new_front_port_id ? String(req.body.new_front_port_id) : '';

    if (!newFrontDeviceId || !newFrontPortId) {
      throw createHttpError(400, 'new_front_device_id and new_front_port_id are required');
    }

    const result = await reassignFrontOdp({
      odpPortId,
      newFrontDeviceId,
      newFrontPortId,
      actorUserId: req.auth.appUser.id,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    return sendSuccess(res, result, 'ODP front device reassigned successfully');
  } catch (error) {
    return next(error);
  }
});

module.exports = { deviceRouter };
