// W9
const { onEvent } = require('../events');
const { complaintUpdated } = require('../../ondc/liveIgm');

onEvent('complaint.updated', complaintUpdated);
