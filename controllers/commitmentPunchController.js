/**
 * Commitment Punch Controller
 */

const commitmentPunchService = require('../services/commitmentPunchService');
const { ResponseUtil, Logger } = require('../utils');
const { whatsappShareService } = require('../services/whatsappShareService');

/**
 * POST /api/v1/commitment-punch
 * Create a new commitment (one or more product rows)
 */
const createCommitment = async (req, res, next) => {
  try {
    const { rows, ...data } = req.body;
    Logger.info('Creating commitment punch', { party: data.party_name, rows: rows?.length || 1 });
    const result = await commitmentPunchService.createCommitment(data, rows || []);
    return ResponseUtil.success(res, result.data, result.message, 201);
  } catch (error) {
    Logger.error('Error creating commitment', error);
    next(error);
  }
};

/**
 * GET /api/v1/commitment-punch
 * Fetch all commitments with optional filters
 */
const getAll = async (req, res, next) => {
  try {
    const { page, limit, party_name, search } = req.query;
    const result = await commitmentPunchService.getAll({ party_name, search }, { page, limit });
    return ResponseUtil.success(res, { commitments: result.data, pagination: result.pagination }, 'Commitments fetched');
  } catch (error) {
    Logger.error('Error fetching commitments', error);
    next(error);
  }
};

/**
 * GET /api/v1/commitment-punch/pending
 * Fetch pending commitments (planned1 NOT NULL, actual1 IS NULL)
 */
const getPending = async (req, res, next) => {
  try {
    const { page, limit, search, tab } = req.query;
    const result = await commitmentPunchService.getPending({ search, tab }, { page, limit });
    return ResponseUtil.success(res, { commitments: result.data, pagination: result.pagination }, 'Pending commitments fetched');
  } catch (error) {
    Logger.error('Error fetching pending commitments', error);
    next(error);
  }
};

/**
 * GET /api/v1/commitment-punch/:id/details
 * Fetch all processed details (commitment_details rows) for a commitment
 */
const getDetails = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await commitmentPunchService.getDetails(id);
    return ResponseUtil.success(res, result.data, result.message);
  } catch (error) {
    Logger.error('Error fetching commitment details', error);
    next(error);
  }
};

/**
 * PUT /api/v1/commitment-punch/:id/process
 * Process a commitment (set PO details, SKU details, mark actual1)
 */
const processCommitment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await commitmentPunchService.processCommitment(id, req.body);

    // Trigger WhatsApp notification
    try {
      const orderData = req.body;
      const targetPage = 'Approval of Order'; // Commitment process always creates orders pending in this stage
      
      const docDetails = {
        stage: `🆕 *New Order (from Commitment)*`,
        order_type: orderData.order_type || 'Regular',
        do_date: orderData.actual_delivery_date || orderData.end_date,
        do_number: result.data.order_no,
        customer_name: result.data.detail?.customer_name, 
        oil_type: orderData.sku, 
        order_punch_remarks: orderData.remarks
      };

      if (req.pageAccessDetails) {
        Logger.info(`[WHATSAPP] Commitment process notification — targetPage: "${targetPage}", totalUsers: ${req.pageAccessDetails.length}, orderNo: ${result.data.order_no}`);
        Logger.info(`[WHATSAPP] docDetails:`, JSON.stringify(docDetails));
        whatsappShareService(docDetails, req.pageAccessDetails, targetPage)
          .then(() => Logger.info(`[WHATSAPP] whatsappShareService call completed for order ${result.data.order_no}`))
          .catch((err) => Logger.warn('Failed to send WhatsApp notification for commitment process', err));
      } else {
        Logger.warn(`[WHATSAPP] Skipping notification — req.pageAccessDetails is not set (pageAccess middleware may not have run)`);
      }
    } catch (notifyError) {
      Logger.warn('Failed to send WhatsApp notification for commitment process', notifyError);
    }

    return ResponseUtil.success(res, result.data, result.message);
  } catch (error) {
    Logger.error('Error processing commitment', error);
    next(error);
  }
};

/**
 * PUT /api/v1/commitment-punch/:id/preclose
 * Preclose the remaining commitment balance (no further processing allowed)
 */
const precloseCommitment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await commitmentPunchService.precloseCommitment(id, req.body || {});
    return ResponseUtil.success(res, result.data, result.message);
  } catch (error) {
    Logger.error('Error preclosing commitment', error);
    next(error);
  }
};

// ─── Excess-quantity approval ────────────────────────────────────────────────

const forbidden = () => { const e = new Error('You do not have permission to approve commitment excess requests'); e.statusCode = 403; return e; };

/** POST /api/v1/commitment-punch/:id/excess-request — send an over-pending process for approval */
const createExcessRequest = async (req, res, next) => {
  try {
    const result = await commitmentPunchService.createExcessRequest(req.params.id, req.body || {}, req.user || {});
    return ResponseUtil.success(res, result.data, result.message, 201);
  } catch (error) {
    Logger.error('Error creating commitment excess request', error);
    next(error);
  }
};

/** GET /api/v1/commitment-punch/excess-requests?status=Pending — list requests (+ can_approve for this user) */
const listExcessRequests = async (req, res, next) => {
  try {
    const { status, commitment_id } = req.query;
    const result = await commitmentPunchService.listExcessRequests({ status, commitment_id });
    const canApprove = await commitmentPunchService.canApproveExcess(req.user);
    return ResponseUtil.success(res, { requests: result.data, can_approve: canApprove }, 'Excess requests fetched');
  } catch (error) {
    Logger.error('Error fetching commitment excess requests', error);
    next(error);
  }
};

/** PUT /api/v1/commitment-punch/excess-requests/:id/approve — approve and create the orders */
const approveExcessRequest = async (req, res, next) => {
  try {
    if (!(await commitmentPunchService.canApproveExcess(req.user))) throw forbidden();
    const result = await commitmentPunchService.approveExcessRequest(req.params.id, req.body || {}, req.user || {});

    // Same WhatsApp notification as a normal commitment process, once per created order
    try {
      const targetPage = 'Approval of Order';
      if (req.pageAccessDetails) {
        const { rows = [], details = [], order_nos = [] } = result.data;
        order_nos.forEach((orderNo, i) => {
          const orderData = rows[i] || {};
          const docDetails = {
            stage: `🆕 *New Order (from Commitment)*`,
            order_type: orderData.order_type || 'Regular',
            do_date: orderData.actual_delivery_date || orderData.end_date,
            do_number: orderNo,
            customer_name: details[i]?.customer_name,
            oil_type: orderData.sku,
            order_punch_remarks: orderData.remarks,
          };
          whatsappShareService(docDetails, req.pageAccessDetails, targetPage)
            .catch((err) => Logger.warn('Failed to send WhatsApp notification for approved commitment excess', err));
        });
      }
    } catch (notifyError) {
      Logger.warn('Failed to send WhatsApp notification for approved commitment excess', notifyError);
    }

    return ResponseUtil.success(res, result.data, result.message);
  } catch (error) {
    Logger.error('Error approving commitment excess request', error);
    next(error);
  }
};

/** PUT /api/v1/commitment-punch/excess-requests/:id/reject */
const rejectExcessRequest = async (req, res, next) => {
  try {
    if (!(await commitmentPunchService.canApproveExcess(req.user))) throw forbidden();
    const result = await commitmentPunchService.rejectExcessRequest(req.params.id, req.body || {}, req.user || {});
    return ResponseUtil.success(res, result.data, result.message);
  } catch (error) {
    Logger.error('Error rejecting commitment excess request', error);
    next(error);
  }
};

module.exports = {
  createCommitment, getAll, getPending, processCommitment, getDetails, precloseCommitment,
  createExcessRequest, listExcessRequests, approveExcessRequest, rejectExcessRequest,
};


