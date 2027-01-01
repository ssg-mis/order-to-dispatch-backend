/**
 * Commitment Punch Service
 * Handles business logic for commitment_main and commitment_details tables.
 * When a commitment is processed, a matching row is also created in order_dispatch.
 *
 * Order numbering logic:
 *   - First process of a commitment → increment order_number_sequence → DO-520, insert DO-520A
 *   - Second process same commitment → reuse DO-520 (read from order_dispatch via commitment_details) → DO-520B
 *   - New commitment → new base number DO-521
 *
 * No extra columns needed in commitment_main.
 * commitment_details.po_no stores the order_no for traceability.
 */

const db = require('../config/db');
const { Logger } = require('../utils');

/**
 * MT preclosed (closed for good) on one commitment PO row (cd = commitment_details,
 * od = order_dispatch). A Dispatch Planning preclose with "transfer to commitment"
 * also lowers cd.sku_quantity — those boxes went back to the commitment, so they are
 * not counted here. Boxes → MT uses the row's own MT-per-box (sku_weight_mt / sku_quantity).
 */
// Excess over the commitment pending that may be approved, as % of the commitment qty
const MAX_EXCESS_PCT = 5;

const PO_PRECLOSE_MT_EXP = `COALESCE(
  GREATEST(COALESCE(od.preclose_qty, 0) - GREATEST(od.order_quantity - cd.sku_quantity, 0), 0)
  * (cd.sku_weight_mt / NULLIF(cd.sku_quantity, 0)), 0)`;
const { buildSearchCondition } = require('../utils/searchUtils');

class CommitmentPunchService {
  /**
   * Calculate Financial Year and determine if it's a legacy date.
   * Legacy is defined as before 2026-04-01.
   * @param {string|Date} date - Date to calculate FY for
   * @returns {{ fy: string, isLegacy: boolean }}
   */
  getFinancialYearDetails(date) {
    const d = date ? new Date(date) : new Date();
    // Legacy format for dates before April 1, 2026
    const isLegacy = d < new Date('2026-04-01');
    
    // Financial year: April to March.
    const month = d.getMonth();
    const year = d.getFullYear();
    const fyStart = month >= 3 ? year : year - 1;
    const fyEnd = fyStart + 1;
    const fy = `${String(fyStart).slice(-2)}-${String(fyEnd).slice(-2)}`;
    
    return { fy, isLegacy };
  }

  /**
   * Generate next commitment number:
   *  - Legacy (before 2026-04-01): COMM-01
   *  - New FY (from 2026-04-01): COMM/YY-YY/001
   */
  async generateCommitmentNo(client, commitmentDate) {
    const { fy, isLegacy } = this.getFinancialYearDetails(commitmentDate);
    
    let prefix, padding;
    if (isLegacy) {
      prefix = `COMM-`;
      padding = 3;
    } else {
      prefix = `COMM/${fy}/`;
      padding = 3;
    }

    const result = await client.query(
      `SELECT commitment_no FROM commitment_main
        WHERE commitment_no LIKE $1
       ORDER BY commitment_no DESC LIMIT 1`,
      [`${prefix}%`]
    );

    let nextSeq = 1;
    if (result.rows.length > 0) {
      const last = result.rows[0].commitment_no;
      const seqPart = last.replace(prefix, '').replace(/[A-Z]+$/, '');
      const parsed = parseInt(seqPart, 10);
      if (!isNaN(parsed)) nextSeq = parsed + 1;
    }
    return `${prefix}${String(nextSeq).padStart(padding, '0')}`;
  }

  /**
   * Generate the next DO order number for a commitment.
   *
   * Strategy:
   *   - Look for existing order_dispatch rows linked to this commitment
   *     via commitment_details (we store the generated order_no in commitment_details.po_no
   *     separately via a dedicated column — but since we don't want new migrations, we
   *     instead look up order_dispatch rows where commitment_details links them).
   *
   * Actually cleaner: we store the base_order_no by querying commitment_details for
   * any prior order_dispatch entries. We use a simple naming convention:
   *   - Find the order_no from the FIRST commitment_detail for this commitment_id
   *     from order_dispatch (via po_no tracking column in commitment_details).
   *
   * Since we do NOT want new columns, we use a different lookup:
   *   - Query order_dispatch WHERE commitment_ref = id ... but that doesn't exist.
   *
   * SIMPLEST approach without any schema change:
   *   - In commitment_details, the field we control is: we store the generated order_no
   *     into the 'po_no' field is not right either.
   *
   * FINAL DECISION: Use a temp lookup column approach:
   *   - When we insert into commitment_details, we need to know the order_no.
   *   - We store the base_order_no in a separate lookup: query order_dispatch for
   *     rows whose order_no matches a pattern we derive from commitment_details.
   *
   * Actually the CLEANEST solution with zero schema changes:
   *   We store the generated order_no in commitment_details.po_no is wrong because po_no
   *   is a real PO field.
   *
   * => We will use commitment_main.base_order_no BUT handle it gracefully if the
   *    column doesn't exist yet (catch the error and add it dynamically).
   *
   * => Better: Add the column in the service itself on first use.
   *
   * We will attempt to ensure the column exists by running ALTER TABLE IF NOT EXISTS
   * at the start of the first processCommitment call.
   */

  /**
   * Ensure base_order_no column exists on commitment_main.
   * Uses ALTER TABLE ... ADD COLUMN IF NOT EXISTS (safe / idempotent).
   */
  /**
   * Ensure necessary columns exist. (Idempotent)
   */
  async ensureColumns() {
    try {
      await db.query(`ALTER TABLE commitment_main ADD COLUMN IF NOT EXISTS address TEXT`);
      
      // Increase precision for quantity columns
      await db.query(`ALTER TABLE commitment_main ALTER COLUMN quantity TYPE NUMERIC(15,4)`);
      // commitment_details columns
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS broker_name VARCHAR(255)`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS salesperson_name VARCHAR(255)`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS sku_weight_mt NUMERIC(15,4)`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS order_type_delivery_purpose TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS depo_name TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS advance_payment TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS advance_ammount_to_be_taken TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS payment_terms TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS is_order_through TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS order_type_regular_preapproval TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS start_date DATE`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS end_date DATE`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS actual_delivery_date DATE`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS upload_copy TEXT`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS remarks TEXT`);
      // order_dispatch columns
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS payment_terms TEXT`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS advance_amount NUMERIC(15,2)`);
      
      // Increase precision for order_dispatch quantity columns
      await db.query(`ALTER TABLE order_dispatch ALTER COLUMN order_quantity TYPE NUMERIC(15,4)`);
      await db.query(`ALTER TABLE order_dispatch ALTER COLUMN remaining_dispatch_qty TYPE NUMERIC(15,4)`);
      
      console.log('✅ Database schema updated for decimal precision.');
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS advance_payment_to_be_taken TEXT`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS start_date DATE`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS end_date DATE`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS delivery_date DATE`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS is_order_through TEXT`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS order_type_regular_preapproval TEXT`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS remarks TEXT`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS order_punch_remarks TEXT`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS upload_copy TEXT`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS future_period_date DATE`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS future_period_date DATE`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS order_no VARCHAR(50)`);
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS ordercategory VARCHAR(50)`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS preclose_qty NUMERIC(15,4) DEFAULT 0`);
      await db.query(`ALTER TABLE order_dispatch ADD COLUMN IF NOT EXISTS preclose_user VARCHAR(255)`);
      // Commitment preclose (closes the remaining commitment balance)
      await db.query(`ALTER TABLE commitment_main ADD COLUMN IF NOT EXISTS preclose_qty NUMERIC(15,4) DEFAULT 0`);
      await db.query(`ALTER TABLE commitment_main ADD COLUMN IF NOT EXISTS preclose_remarks TEXT`);
      await db.query(`ALTER TABLE commitment_main ADD COLUMN IF NOT EXISTS preclose_user VARCHAR(255)`);
      await db.query(`ALTER TABLE commitment_main ADD COLUMN IF NOT EXISTS preclosed_at TIMESTAMPTZ`);
      // Excess-quantity approval requests (processing more than the commitment pending)
      await db.query(`
        CREATE TABLE IF NOT EXISTS commitment_excess_requests (
          id SERIAL PRIMARY KEY,
          commitment_id INTEGER NOT NULL,
          commitment_no VARCHAR(50),
          party_name TEXT,
          oil_type TEXT,
          status VARCHAR(20) NOT NULL DEFAULT 'Pending',
          rows JSONB NOT NULL,
          commitment_qty NUMERIC(15,4),
          processed_mt_at_request NUMERIC(15,4),
          preclose_mt_at_request NUMERIC(15,4),
          pending_mt_at_request NUMERIC(15,4),
          requested_mt NUMERIC(15,4),
          excess_mt NUMERIC(15,4),
          reason TEXT,
          requested_by VARCHAR(255),
          requested_by_id INTEGER,
          requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          reviewed_by VARCHAR(255),
          reviewed_by_id INTEGER,
          reviewed_at TIMESTAMPTZ,
          review_remarks TEXT,
          pending_mt_at_review NUMERIC(15,4),
          order_nos TEXT[]
        )`);
      // At most one open request per commitment
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS ux_commitment_excess_pending
        ON commitment_excess_requests (commitment_id) WHERE status = 'Pending'`);
      // Links a PO row to the approved excess request that created it
      await db.query(`ALTER TABLE commitment_details ADD COLUMN IF NOT EXISTS excess_request_id INTEGER`);
    } catch (err) {
      Logger.warn('Error in ensureColumns (safe to ignore if columns exist):', err.message);
    }
  }

  async ensureBaseOrderNoColumn(client) {
    await client.query(
      `ALTER TABLE commitment_main ADD COLUMN IF NOT EXISTS base_order_no VARCHAR(50)`
    );
  }

  /**
   * Generate DO order number.
   * @param {object} client - DB client (within transaction)
   * @param {string|null} existingBase - If already assigned, reuse it; otherwise generate new
   * @returns {{ orderNo: string, baseOrderNo: string }}
   */
  /**
   * Generate DO order number.
   * Matches the logic in the database trigger generate_order_number().
   * @param {object} client - DB client (within transaction)
   * @param {string|Date} date - Date to determine FY format
   * @returns {{ orderNo: string }}
   */
  async generateOrderNo(client, date) {
    const { fy, isLegacy } = this.getFinancialYearDetails(date);
    
    let prefix, padding;
    if (isLegacy) {
      prefix = `DO-`;
      padding = 3;
    } else {
      prefix = `DO/${fy}/`;
      padding = 4;
    }

    // Find the latest order_no using this specific prefix
    const latestRes = await client.query(
      `SELECT order_no FROM order_dispatch
       WHERE order_no LIKE $1
       ORDER BY order_no DESC
       LIMIT 1`,
      [`${prefix}%`]
    );

    let nextNum = 1;
    if (latestRes.rows.length > 0) {
      const latestNo = latestRes.rows[0].order_no;
      const numPart = latestNo.replace(prefix, '').replace(/[A-Za-z]+$/, '');
      const parsed = parseInt(numPart, 10);
      if (!isNaN(parsed)) nextNum = parsed + 1;
    }

    const orderNo = `${prefix}${String(nextNum).padStart(padding, '0')}`;
    return { orderNo };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // CREATE COMMITMENT
  // ─────────────────────────────────────────────────────────────────────────

  async createCommitment(data, rows = []) {
    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      const baseNo = await this.generateCommitmentNo(client, data.commitment_date);
      const inserted = [];
      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const items = rows.length > 0 ? rows : [data];

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const suffix = items.length > 1 ? letters[i] : '';
        const commitmentNo = `${baseNo}${suffix}`;

        const res = await client.query(
          `INSERT INTO commitment_main
            (commitment_no, commitment_date, party_name, oil_type, quantity, unit, rate, planned1,
             customer_contact_person_name, whatsapp_no, address)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           RETURNING *`,
          [
            commitmentNo,
            data.commitment_date || null,
            data.party_name || null,
            item.oil_type || null,
            item.quantity || null,
            item.unit || null,
            item.rate || null,
            data.commitment_date || null,
            data.customer_contact_person_name || null,
            data.whatsapp_no || null,
            data.address || null,
          ]
        );
        inserted.push(res.rows[0]);
      }

      await client.query('COMMIT');
      Logger.info(`Created ${inserted.length} commitment row(s). Base: ${baseNo}`);

      return {
        success: true,
        message: 'Commitment created successfully',
        data: { commitment_no: baseNo, commitments: inserted },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      Logger.error('Error creating commitment', error);
      throw error;
    } finally {
      client.release();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GET ALL
  // ─────────────────────────────────────────────────────────────────────────

  async getAll(filters = {}, pagination = {}) {
    try {
      const page = parseInt(pagination.page) || 1;
      const limit = parseInt(pagination.limit) || 20;
      const offset = (page - 1) * limit;

      let where = [];
      let params = [];
      let idx = 1;

      if (filters.party_name) {
        where.push(`party_name ILIKE $${idx}`);
        params.push(`%${filters.party_name}%`);
        idx++;
      }
      if (filters.search) {
        const { clause: sClause, params: sParams, newIndex: sIdx } = buildSearchCondition(['commitment_no'], filters.search, idx);
        where.push(sClause);
        params.push(...sParams);
        idx = sIdx;
      }

      const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

      const countRes = await db.query(
        `SELECT COUNT(*) FROM commitment_main ${whereClause}`,
        params
      );
      const total = parseInt(countRes.rows[0].count);

      const dataRes = await db.query(
        `SELECT * FROM commitment_main ${whereClause}
         ORDER BY timestamp DESC, commitment_no ASC
         LIMIT $${idx} OFFSET $${idx + 1}`,
        [...params, limit, offset]
      );

      return {
        success: true,
        data: dataRes.rows,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    } catch (error) {
      Logger.error('Error fetching commitments', error);
      throw error;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GET PENDING
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * tab = 'pending' (default): open commitments, plus closed ones (Completed /
   *        Preclosed) whose POs are still pending delivery — those are read-only.
   * tab = 'history': fully closed — commitment closed AND nothing left to deliver.
   */
  async getPending(filters = {}, pagination = {}) {
    try {
      await this.ensureColumns();
      const page = parseInt(pagination.page) || 1;
      const limit = parseInt(pagination.limit) || 50;
      const offset = (page - 1) * limit;
      const tab = filters.tab === 'history' ? 'history' : 'pending';

      let where = [`cm.planned1 IS NOT NULL`];
      let params = [];
      let idx = 1;

      if (filters.search) {
        const { clause: sClause, params: sParams, newIndex: sIdx } = buildSearchCondition(['cm.commitment_no'], filters.search, idx);
        where.push(sClause);
        params.push(...sParams);
        idx = sIdx;
      }

      const whereClause = `WHERE ${where.join(' AND ')}`;

      // Per-commitment figures (same formulas as before; preclose_qty is taken out
      // of the commitment pending balance)
      const baseQuery = `
        SELECT
          cm.id,
          cm.commitment_no,
          cm.commitment_date,
          cm.party_name,
          cm.oil_type,
          cm.quantity,
          cm.unit,
          cm.rate,
          cm.planned1,
          cm.timestamp,
          COALESCE(cm.preclose_qty, 0) AS preclose_qty,
          cm.preclose_remarks,
          cm.preclose_user,
          cm.preclosed_at,
          COALESCE((
            SELECT SUM(cd.sku_weight_mt)
            FROM commitment_details cd
            WHERE cd.commitment_id = cm.id
          ), 0) AS processed_qty,
          -- Delivery = dispatched share of the PO, minus what was preclosed in Dispatch
          -- Planning (so Delivery + PO Pending + PO Preclose = PO Raised)
          COALESCE((
            SELECT SUM(
              CASE
                WHEN od.order_quantity > 0 THEN
                  ((od.order_quantity - od.remaining_dispatch_qty) / od.order_quantity) * cd.sku_weight_mt
                ELSE 0
              END
              - ${PO_PRECLOSE_MT_EXP}
            )
            FROM commitment_details cd
            JOIN order_dispatch od ON od.order_no = cd.order_no
            WHERE cd.commitment_id = cm.id
          ), 0) AS delivery_qty,
          -- PO Preclose (MT): qty preclosed on this commitment's POs in Dispatch Planning
          COALESCE((
            SELECT SUM(${PO_PRECLOSE_MT_EXP})
            FROM commitment_details cd
            JOIN order_dispatch od ON od.order_no = cd.order_no
            WHERE cd.commitment_id = cm.id
          ), 0) AS po_preclose_raw_qty,
          COALESCE((
            SELECT SUM(
              CASE 
                WHEN od.order_quantity > 0 THEN 
                  (od.remaining_dispatch_qty / od.order_quantity) * cd.sku_weight_mt
                ELSE 0 
              END
            )
            FROM commitment_details cd
            JOIN order_dispatch od ON od.order_no = cd.order_no
            WHERE cd.commitment_id = cm.id
          ), 0) AS po_pending_qty,
          -- Excess-quantity request waiting for approval (at most one per commitment)
          (SELECT er.id FROM commitment_excess_requests er
            WHERE er.commitment_id = cm.id AND er.status = 'Pending' LIMIT 1) AS pending_excess_request_id,
          (SELECT er.requested_mt FROM commitment_excess_requests er
            WHERE er.commitment_id = cm.id AND er.status = 'Pending' LIMIT 1) AS pending_excess_mt,
          (SELECT COUNT(*)::int FROM commitment_excess_requests er
            WHERE er.commitment_id = cm.id AND er.status = 'Approved') AS approved_excess_count
        FROM commitment_main cm
        ${whereClause}
      `;

      // Closed = preclosed, or nothing left of the commitment to raise POs against.
      // History = closed AND every PO fully delivered (PO pending shows 0.0000).
      const statusQuery = `
        WITH base AS (${baseQuery}),
        calc AS (
          SELECT base.*,
            GREATEST(base.quantity - base.processed_qty - base.preclose_qty, 0) AS remaining_qty,
            -- Pre-close PO Qty counts only what is within the commitment qty: the part of
            -- a closed DO that was above the commitment (approved excess) is left out
            GREATEST(base.po_preclose_raw_qty - GREATEST(base.processed_qty - base.quantity, 0), 0) AS po_preclose_qty,
            (base.preclosed_at IS NOT NULL OR base.quantity - base.processed_qty - base.preclose_qty <= 0) AS is_closed
          FROM base
        )
        SELECT calc.*,
          CASE WHEN calc.preclosed_at IS NOT NULL THEN 'Preclosed'
               WHEN calc.pending_excess_request_id IS NOT NULL THEN 'Approval Pending'
               WHEN calc.is_closed THEN 'Completed'
               ELSE 'Pending' END AS status
        FROM calc
        WHERE ${tab === 'history'
          ? 'calc.is_closed AND calc.po_pending_qty < 0.00005 AND calc.pending_excess_request_id IS NULL'
          : 'NOT (calc.is_closed AND calc.po_pending_qty < 0.00005 AND calc.pending_excess_request_id IS NULL)'}
      `;

      const countRes = await db.query(`SELECT COUNT(*) FROM (${statusQuery}) t`, params);
      const total = parseInt(countRes.rows[0]?.count || '0');

      const dataRes = await db.query(
        `${statusQuery}
         ORDER BY is_closed ASC, timestamp DESC, commitment_no ASC
         LIMIT $${idx} OFFSET $${idx + 1}`,
        [...params, limit, offset]
      );


      return {
        success: true,
        data: dataRes.rows,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    } catch (error) {
      Logger.error('Error fetching pending commitments', error);
      throw error;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PRECLOSE COMMITMENT
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Close the whole remaining commitment balance. After this the commitment
   * can no longer be processed (no new POs). POs already raised are untouched.
   */
  async precloseCommitment(id, data = {}) {
    if (!String(data.remarks || '').trim()) {
      const err = new Error('Remarks are required to preclose a commitment');
      err.statusCode = 400;
      throw err;
    }
    await this.ensureColumns();
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      const cmRes = await client.query(`SELECT * FROM commitment_main WHERE id = $1 FOR UPDATE`, [id]);
      if (cmRes.rows.length === 0) throw new Error('Commitment not found');
      const cm = cmRes.rows[0];
      if (cm.preclosed_at) throw new Error(`Commitment ${cm.commitment_no} is already preclosed`);
      await this.assertNoPendingExcess(client, cm);

      const processedRes = await client.query(
        `SELECT COALESCE(SUM(sku_weight_mt), 0) AS processed_mt FROM commitment_details WHERE commitment_id = $1`,
        [id]
      );
      const processedMt = parseFloat(processedRes.rows[0].processed_mt) || 0;
      const remainingMt = parseFloat(cm.quantity) - processedMt - (parseFloat(cm.preclose_qty) || 0);
      if (!(remainingMt > 0)) throw new Error(`Commitment ${cm.commitment_no} has no pending quantity to preclose`);

      const upd = await client.query(
        `UPDATE commitment_main
         SET preclose_qty = COALESCE(preclose_qty, 0) + $1,
             preclose_remarks = $2,
             preclose_user = $3,
             preclosed_at = NOW()
         WHERE id = $4
         RETURNING id, commitment_no, preclose_qty, preclosed_at`,
        [remainingMt, String(data.remarks).trim(), data.username || null, id]
      );
      await client.query('COMMIT');
      Logger.info(`[COMMITMENT PRECLOSE] ${cm.commitment_no} preclosed ${remainingMt.toFixed(4)} MT by ${data.username || 'unknown'}`);
      return {
        success: true,
        message: `Commitment ${cm.commitment_no} preclosed (${remainingMt.toFixed(4)} MT)`,
        data: upd.rows[0],
      };
    } catch (error) {
      await client.query('ROLLBACK');
      Logger.error('Error preclosing commitment', error);
      throw error;
    } finally {
      client.release();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PROCESS COMMITMENT
  // ─────────────────────────────────────────────────────────────────────────

  async processCommitment(id, data = {}) {
    await this.ensureColumns();
    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      // ── Step 1: Fetch commitment_main row ─────────────────────────
      const cmRes = await client.query(
        `SELECT * FROM commitment_main WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (cmRes.rows.length === 0) throw new Error('Commitment not found');
      const cm = cmRes.rows[0];
      if (cm.preclosed_at) throw new Error(`Commitment ${cm.commitment_no} is preclosed and cannot be processed`);
      await this.assertNoPendingExcess(client, cm);

      // ── Steps 2-6: validate balance, create PO detail + order ─────
      const { detail, orderNo } = await this.processRowInTx(client, cm, data);

      await client.query('COMMIT');

      Logger.info(
        `Commitment ID ${id} processed. Order ${orderNo} created in order_dispatch.`
      );

      return {
        success: true,
        message: `Commitment processed successfully. Order No: ${orderNo}`,
        data: {
          detail,
          order_no: orderNo,
        },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      Logger.error('Error processing commitment', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Throws if the commitment has an excess-quantity request waiting for approval. */
  async assertNoPendingExcess(client, cm) {
    const r = await client.query(
      `SELECT id FROM commitment_excess_requests WHERE commitment_id = $1 AND status = 'Pending' LIMIT 1`,
      [cm.id]
    );
    if (r.rows.length) {
      const err = new Error(`Commitment ${cm.commitment_no} has an excess-quantity request waiting for admin approval. Approve or reject it first.`);
      err.statusCode = 409;
      throw err;
    }
  }

  /**
   * Creates one PO row for a commitment inside the caller's transaction
   * (cm must already be locked FOR UPDATE):
   * commitment_details row + order_dispatch row with a fresh DO number.
   * opts.allowExcess     — skip the "exceeds commitment pending" check (approved excess)
   * opts.excessRequestId — stamps commitment_details.excess_request_id for tracking
   */
  async processRowInTx(client, cm, data = {}, opts = {}) {
      const id = cm.id;

      // ── Step 2: Fetch SKU factor and calculate MT ──────────────────
      const skuQty = parseFloat(data.sku_quantity) || 0;
      if (skuQty <= 0) throw new Error('SKU quantity must be greater than 0');

      const skuRes = await client.query(
        `SELECT sku_weight
         FROM sku_details
         WHERE sku_name = $1`,
        [data.sku]
      );
      if (skuRes.rows.length === 0) throw new Error(`SKU "${data.sku}" not found in master`);
      
      const skuWeightKg = parseFloat(skuRes.rows[0].sku_weight) || 0;
      
      // Formula: (Weight in KG per box / 1000) * quantity = Metric Tons
      const requestedMt = (skuWeightKg / 1000) * skuQty;

      // Calculate already processed MT for this commitment
      const processedRes = await client.query(
        `SELECT COALESCE(SUM(sku_weight_mt), 0) AS processed_mt
         FROM commitment_details WHERE commitment_id = $1`,
        [id]
      );
      const processedMt = parseFloat(processedRes.rows[0].processed_mt) || 0;
      const remainingMt = parseFloat(cm.quantity) - processedMt - (parseFloat(cm.preclose_qty) || 0);

      if (!opts.allowExcess && requestedMt > remainingMt + 0.0001) {
        const err = new Error(
          `Requested SKU weight (${requestedMt.toFixed(4)} MT) exceeds remaining commitment balance (${remainingMt.toFixed(4)} MT). Send it for admin approval instead.`
        );
        err.statusCode = 400;
        err.code = 'EXCEEDS_COMMITMENT';
        throw err;
      }

      // ── Step 3: Calculate delay ────────────────────────────────────
      const today = new Date().toISOString().split('T')[0];
      let delay = null;
      if (cm.planned1) {
        const planned = new Date(cm.planned1);
        const actual = new Date(today);
        delay = Math.round((actual - planned) / (1000 * 60 * 60 * 24));
      }

      // ── Step 4: Generate DO order number ──────────────────────────
      // Always generate a fresh sequential number for each process submission
      // Use the PO date for the order FY format
      const { orderNo } = await this.generateOrderNo(client, data.po_date || cm.commitment_date);

      const orderTitleCase = data.order_type ? (data.order_type.charAt(0).toUpperCase() + data.order_type.slice(1)) : 'Regular';
      const transportTitleCase = data.transport_type ? (data.transport_type.charAt(0).toUpperCase() + data.transport_type.slice(1)) : (cm.transport_type || 'Ex-Depot');

      // ── Step 5: Insert into commitment_details ─────────────────────
      const detailRes = await client.query(
        `INSERT INTO commitment_details
          (commitment_id, actual1, delay1, po_no, po_date, sku, sku_quantity, sku_rate, order_type, transport_type, broker_name, salesperson_name, sku_weight_mt, order_type_delivery_purpose, depo_name, advance_payment, advance_ammount_to_be_taken, payment_terms, is_order_through, order_type_regular_preapproval, start_date, end_date, actual_delivery_date, upload_copy, remarks, future_period_date, order_no, ordercategory, excess_request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
         RETURNING *`,
        [
          id,
          today,
          delay,
          data.po_no || null,
          data.po_date || null,
          data.sku || null,
          skuQty,
          data.sku_rate || null,
          orderTitleCase,
          transportTitleCase,
          data.broker_name || null,
          data.salesperson_name || null,
          requestedMt,
          data.order_type_delivery_purpose || null,
          data.depo_name || null,
          data.advance_payment || null,
          data.advance_payment_taken || null,
          data.payment_terms || null,
          data.is_order_through || null,
          data.order_type_regular_preapproval || null,
          data.start_date || null,
          data.end_date || null,
          data.actual_delivery_date || null,
          data.upload_copy || null,
          data.remarks || null,
          data.future_period_date || null,
          orderNo,
          data.order_category || 'Sales',
          opts.excessRequestId || null,
        ]
      );

      // ── Step 6: Insert into order_dispatch ────────────────────────
      const nowIso = new Date().toISOString();
      await client.query(
        `INSERT INTO order_dispatch
          (order_no, order_type, customer_name, product_name, oil_type,
           order_quantity, rate_of_material, uom, type_of_transporting,
           party_so_date,
           planned_2, remaining_dispatch_qty,
           timestamp_created, created_at,
           broker_name, salesperson_name, is_order_through_broker,
           order_type_delivery_purpose, depo_name, payment_terms, advance_amount, advance_payment_to_be_taken,
           start_date, end_date, delivery_date,
           is_order_through, order_type_regular_preapproval,
           order_punch_remarks, upload_copy, future_period_date, order_category,
           customer_contact_person_name, customer_contact_person_whatsapp_no, customer_address,
           order_punch_user)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35)`,
        [
          orderNo,
          orderTitleCase,
          cm.party_name || null,
          data.sku || null,
          cm.oil_type || null,
          skuQty,
          parseFloat(data.sku_rate) || parseFloat(cm.rate) || null,
          cm.unit || 'Metric Ton',
          transportTitleCase,
          cm.commitment_date || null,
          nowIso,
          skuQty,
          nowIso,
          nowIso,
          data.broker_name || null,
          data.salesperson_name || null,
          !!data.broker_name,
          data.order_type_delivery_purpose || null,
          data.depo_name || null,
          data.payment_terms || null,
          data.advance_payment ? parseFloat(data.advance_payment) : null,
          data.advance_payment_taken || null,
          data.start_date || null,
          data.end_date || null,
          data.actual_delivery_date || null,
          data.is_order_through || null,
          data.order_type_regular_preapproval || null,
          data.remarks || null,
          data.upload_copy || null,
          data.future_period_date || null,
          data.order_category || 'Sales',
          cm.customer_contact_person_name || null,
          cm.whatsapp_no || null,
          cm.address || null,
          data.user_id || null,
        ]
      );

      return { detail: detailRes.rows[0], orderNo, requestedMt };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // EXCESS QUANTITY APPROVAL
  // Processing more than the commitment pending is sent to an approver. Nothing
  // is created until it is approved; on approval every SKU row is processed in
  // one transaction through processRowInTx (same code as a normal process).
  // ─────────────────────────────────────────────────────────────────────────

  /** Admin / super_admin, or a user with the "can_approve_commitment_excess" feature. */
  async canApproveExcess(user) {
    if (!user) return false;
    if (user.role === 'admin' || user.role === 'super_admin') return true;
    const r = await db.query(`SELECT role, features FROM login WHERE id = $1`, [user.id]);
    const row = r.rows[0];
    if (!row) return false;
    if (row.role === 'admin' || row.role === 'super_admin') return true;
    let f = row.features;
    if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = {}; } }
    return !!(f && f.can_approve_commitment_excess === true);
  }

  /** Current commitment balance inside a transaction (cm locked by the caller). */
  async balanceOf(client, cm) {
    const r = await client.query(
      `SELECT COALESCE(SUM(sku_weight_mt), 0) AS processed_mt FROM commitment_details WHERE commitment_id = $1`,
      [cm.id]
    );
    const processed = parseFloat(r.rows[0].processed_mt) || 0;
    const preclose = parseFloat(cm.preclose_qty) || 0;
    const qty = parseFloat(cm.quantity) || 0;
    return { qty, processed, preclose, pending: qty - processed - preclose };
  }

  /**
   * Raise a request to process more than the commitment pending.
   * data.rows = the same per-SKU payloads a normal process sends; data.reason is required.
   */
  async createExcessRequest(id, data = {}, user = {}) {
    const reason = String(data.reason || '').trim();
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const bad = (msg) => { const e = new Error(msg); e.statusCode = 400; return e; };
    if (!reason) throw bad('Reason is required for an excess-quantity request');
    if (!rows.length) throw bad('At least one SKU row is required');
    if (rows.length > 50) throw bad('Too many SKU rows in one request');

    await this.ensureColumns();
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      const cmRes = await client.query(`SELECT * FROM commitment_main WHERE id = $1 FOR UPDATE`, [id]);
      if (!cmRes.rows.length) throw new Error('Commitment not found');
      const cm = cmRes.rows[0];
      if (cm.preclosed_at) throw bad(`Commitment ${cm.commitment_no} is preclosed and cannot be processed`);
      await this.assertNoPendingExcess(client, cm);

      // MT of every row, same formula as processRowInTx
      let requestedMt = 0;
      const cleanRows = [];
      for (const row of rows) {
        const skuQty = parseFloat(row.sku_quantity) || 0;
        if (skuQty <= 0) throw bad('SKU quantity must be greater than 0');
        const skuRes = await client.query(`SELECT sku_weight FROM sku_details WHERE sku_name = $1`, [row.sku]);
        if (!skuRes.rows.length) throw bad(`SKU "${row.sku}" not found in master`);
        const mt = ((parseFloat(skuRes.rows[0].sku_weight) || 0) / 1000) * skuQty;
        requestedMt += mt;
        cleanRows.push({ ...row, sku_quantity: skuQty, _mt: mt });
      }

      const bal = await this.balanceOf(client, cm);
      if (requestedMt <= bal.pending + 0.0001) {
        throw bad(`Requested ${requestedMt.toFixed(4)} MT is within the commitment pending (${bal.pending.toFixed(4)} MT). Process it normally.`);
      }
      const excessMt = requestedMt - Math.max(bal.pending, 0);
      const maxExcessMt = bal.qty * MAX_EXCESS_PCT / 100;
      if (excessMt > maxExcessMt + 0.0001) {
        throw bad(`Excess of ${excessMt.toFixed(4)} MT is more than the allowed ${MAX_EXCESS_PCT}% of the commitment qty (${maxExcessMt.toFixed(4)} MT)`);
      }

      const ins = await client.query(
        `INSERT INTO commitment_excess_requests
          (commitment_id, commitment_no, party_name, oil_type, status, rows,
           commitment_qty, processed_mt_at_request, preclose_mt_at_request, pending_mt_at_request,
           requested_mt, excess_mt, reason, requested_by, requested_by_id)
         VALUES ($1,$2,$3,$4,'Pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [cm.id, cm.commitment_no, cm.party_name, cm.oil_type, JSON.stringify(cleanRows),
         bal.qty, bal.processed, bal.preclose, bal.pending,
         requestedMt, excessMt, reason, user.username || null, user.id || null]
      );
      await client.query('COMMIT');
      Logger.info(`[COMMITMENT EXCESS] Request #${ins.rows[0].id} for ${cm.commitment_no}: ${requestedMt.toFixed(4)} MT (excess ${excessMt.toFixed(4)} MT) by ${user.username || 'unknown'}`);
      return {
        success: true,
        message: `Sent for approval: ${requestedMt.toFixed(4)} MT requested, ${excessMt.toFixed(4)} MT above the commitment pending`,
        data: ins.rows[0],
      };
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') { // unique index: another request was raised at the same moment
        error.message = 'This commitment already has an excess-quantity request waiting for approval';
        error.statusCode = 409;
      }
      Logger.error('Error creating commitment excess request', error);
      throw error;
    } finally {
      client.release();
    }
  }

  async listExcessRequests(filters = {}) {
    await this.ensureColumns();
    const where = [];
    const params = [];
    if (filters.status && ['Pending', 'Approved', 'Rejected'].includes(filters.status)) {
      params.push(filters.status); where.push(`status = $${params.length}`);
    }
    if (filters.commitment_id) { params.push(parseInt(filters.commitment_id) || 0); where.push(`commitment_id = $${params.length}`); }
    const res = await db.query(
      `SELECT * FROM commitment_excess_requests
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY (status = 'Pending') DESC, requested_at DESC
       LIMIT 500`,
      params
    );
    return { success: true, data: res.rows };
  }

  /** Approve: process every requested SKU row (above the pending) and record who approved. */
  async approveExcessRequest(requestId, data = {}, user = {}) {
    await this.ensureColumns();
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      const rRes = await client.query(`SELECT * FROM commitment_excess_requests WHERE id = $1 FOR UPDATE`, [requestId]);
      if (!rRes.rows.length) throw new Error('Request not found');
      const reqRow = rRes.rows[0];
      if (reqRow.status !== 'Pending') {
        const e = new Error(`This request is already ${reqRow.status.toLowerCase()}`); e.statusCode = 409; throw e;
      }
      const cmRes = await client.query(`SELECT * FROM commitment_main WHERE id = $1 FOR UPDATE`, [reqRow.commitment_id]);
      if (!cmRes.rows.length) throw new Error('Commitment not found');
      const cm = cmRes.rows[0];
      if (cm.preclosed_at) {
        const e = new Error(`Commitment ${cm.commitment_no} is preclosed; reject this request instead`); e.statusCode = 409; throw e;
      }

      const before = await this.balanceOf(client, cm);
      // Re-check the limit against the balance as it is now
      const excessNow = (parseFloat(reqRow.requested_mt) || 0) - Math.max(before.pending, 0);
      const maxExcessMt = before.qty * MAX_EXCESS_PCT / 100;
      if (excessNow > maxExcessMt + 0.0001) {
        const e = new Error(`Excess is now ${excessNow.toFixed(4)} MT, more than the allowed ${MAX_EXCESS_PCT}% (${maxExcessMt.toFixed(4)} MT). Reject this request.`);
        e.statusCode = 409; throw e;
      }
      const rows = Array.isArray(reqRow.rows) ? reqRow.rows : JSON.parse(reqRow.rows || '[]');
      const orderNos = [];
      const details = [];
      for (const row of rows) {
        const { _mt, ...payload } = row;
        const { detail, orderNo } = await this.processRowInTx(client, cm, payload, { allowExcess: true, excessRequestId: reqRow.id });
        orderNos.push(orderNo);
        details.push(detail);
      }

      const upd = await client.query(
        `UPDATE commitment_excess_requests
         SET status = 'Approved', reviewed_by = $1, reviewed_by_id = $2, reviewed_at = NOW(),
             review_remarks = $3, pending_mt_at_review = $4, order_nos = $5
         WHERE id = $6 RETURNING *`,
        [user.username || null, user.id || null, String(data.remarks || '').trim() || null, before.pending, orderNos, reqRow.id]
      );
      await client.query('COMMIT');
      Logger.info(`[COMMITMENT EXCESS] Request #${reqRow.id} (${cm.commitment_no}) approved by ${user.username || 'unknown'}. Orders: ${orderNos.join(', ')}`);
      return {
        success: true,
        message: `Approved. Order${orderNos.length > 1 ? 's' : ''} created: ${orderNos.join(', ')}`,
        data: { request: upd.rows[0], order_nos: orderNos, details, rows },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      Logger.error('Error approving commitment excess request', error);
      throw error;
    } finally {
      client.release();
    }
  }

  async rejectExcessRequest(requestId, data = {}, user = {}) {
    const remarks = String(data.remarks || '').trim();
    if (!remarks) { const e = new Error('Remarks are required to reject a request'); e.statusCode = 400; throw e; }
    await this.ensureColumns();
    const res = await db.query(
      `UPDATE commitment_excess_requests
       SET status = 'Rejected', reviewed_by = $1, reviewed_by_id = $2, reviewed_at = NOW(), review_remarks = $3
       WHERE id = $4 AND status = 'Pending' RETURNING *`,
      [user.username || null, user.id || null, remarks, requestId]
    );
    if (!res.rows.length) { const e = new Error('Request not found or already reviewed'); e.statusCode = 409; throw e; }
    Logger.info(`[COMMITMENT EXCESS] Request #${requestId} rejected by ${user.username || 'unknown'}: ${remarks}`);
    return { success: true, message: 'Request rejected', data: res.rows[0] };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GET DETAILS FOR A COMMITMENT
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Fetch all commitment_details rows for a given commitment ID.
   * Also returns the parent commitment_main row for context.
   */
  async getDetails(id) {
    try {
      await this.ensureColumns();

      // Parent commitment info
      const cmRes = await db.query(
        `SELECT commitment_no, commitment_date, party_name, oil_type, quantity, unit, rate
         FROM commitment_main WHERE id = $1`,
        [id]
      );
      if (cmRes.rows.length === 0) throw new Error('Commitment not found');
      const commitment = cmRes.rows[0];

      // All processed detail rows for this commitment
      const detailRes = await db.query(
        `SELECT
           cd.id,
           cd.actual1,
           cd.po_no,
           cd.po_date,
           cd.sku,
           cd.sku_quantity,
           cd.sku_rate,
           cd.sku_weight_mt,
           cd.order_type,
           cd.transport_type,
           cd.broker_name,
           cd.salesperson_name,
           cd.order_type_delivery_purpose,
           cd.depo_name,
           cd.advance_payment,
           cd.advance_ammount_to_be_taken,
           cd.payment_terms,
           cd.is_order_through,
           cd.actual_delivery_date,
           cd.remarks,
           cd.upload_copy,
           cd.ordercategory as order_category,
           COALESCE(cd.order_no, (
             SELECT order_no FROM order_dispatch 
             WHERE customer_name = $2
             AND product_name = cd.sku 
             AND order_quantity = cd.sku_quantity
             AND party_so_date = (SELECT commitment_date FROM commitment_main WHERE id = $1)
             LIMIT 1
           )) as order_no
         FROM commitment_details cd
         WHERE cd.commitment_id = $1
         ORDER BY cd.id ASC`,
        [id, commitment.party_name]
      );

      // Total processed
      const totalProcessed = detailRes.rows.reduce(
        (sum, r) => sum + (parseFloat(r.sku_weight_mt) || 0), 0
      );

      return {
        success: true,
        message: 'Commitment details fetched',
        data: {
          commitment,
          details: detailRes.rows,
          total_processed_mt: totalProcessed,
          raise_count: detailRes.rows.length,
        },
      };
    } catch (error) {
      Logger.error('Error fetching commitment details', error);
      throw error;
    }
  }
}

module.exports = new CommitmentPunchService();
