/**
 * Commitment Punch Routes
 */

const express = require('express');
const router = express.Router();
const {
  createCommitment, getAll, getPending, processCommitment, getDetails, precloseCommitment,
  createExcessRequest, listExcessRequests, approveExcessRequest, rejectExcessRequest,
} = require('../controllers/commitmentPunchController');
const { pageAccess } = require('../middleware/pageAccessMiddleware');

// POST /api/v1/commitment-punch — Create a new commitment
router.post('/', createCommitment);

// GET /api/v1/commitment-punch — Get all commitments
router.get('/', getAll);

// GET /api/v1/commitment-punch/pending — Get pending commitments (planned1 NOT NULL, actual1 IS NULL)
router.get('/pending', getPending);

// Excess-quantity approval (defined before the /:id routes)
router.get('/excess-requests', listExcessRequests);
router.put('/excess-requests/:id/approve', pageAccess, approveExcessRequest);
router.put('/excess-requests/:id/reject', rejectExcessRequest);
router.post('/:id/excess-request', createExcessRequest);

// GET /api/v1/commitment-punch/:id/details — Get all processed details for a commitment
router.get('/:id/details', getDetails);

// PUT /api/v1/commitment-punch/:id/process — Process a commitment
router.put('/:id/process', pageAccess, processCommitment);

// PUT /api/v1/commitment-punch/:id/preclose — Preclose the remaining commitment balance
router.put('/:id/preclose', precloseCommitment);

module.exports = router;
