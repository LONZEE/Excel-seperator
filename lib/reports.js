const XLSX = require('xlsx');

function failure(message, status = 502) {
  const error = new Error(message);
  error.status = status;
  error.expose = true;
  return error;
}

function dateRange(start, end) {
  const valid = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!valid(start) || !valid(end)) throw failure('Choose valid start and end batch dates.', 400);
  const days = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
  if (days < 1 || days > 31) throw failure('Select an inclusive batch-date range of 1-31 days.', 400);
  return Array.from({ length: days }, (_, index) =>
    new Date(Date.parse(start) + index * 86400000).toISOString().slice(0, 10));
}

async function readJson(response) {
  if (!response.ok) throw failure(`iPOSpays returned HTTP ${response.status}. No partial report was produced.`);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 10 * 1024 * 1024) throw failure('iPOSpays response is too large. Request fewer batch dates.');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw failure('iPOSpays returned invalid JSON. No report was produced.');
  }
}

function numeric(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw failure(`iPOSpays returned an invalid ${field}. No partial report was produced.`);
  }
  return value;
}

function text(value) {
  return value == null ? '' : String(value);
}

function count(value, field) {
  numeric(value, field);
  if (!Number.isSafeInteger(value) || value < 0) throw failure(`Invalid iPOSpays ${field}.`);
  return value;
}

function normalizeBatch(batch, batchDate) {
  if (!batch || !Array.isArray(batch.batch_profiles)) {
    throw failure('Unexpected iPOSpays batch report structure.');
  }
  const rows = [];
  for (const profile of batch.batch_profiles) {
    if (!Array.isArray(profile.batch_details)) throw failure('Missing transaction details in iPOSpays batch.');
    if (count(profile.transaction_no, 'profile transaction count') !== profile.batch_details.length) {
      throw failure('iPOSpays did not return complete card details. No partial report was produced.');
    }
    for (const tx of profile.batch_details) {
      rows.push({
        batchDate, batchNumber: text(batch.batch_number), profile: text(profile.profile_name),
        paymentMethod: 'Card', transactionId: text(tx.transactionId),
        transactionDate: text(tx.posRequestDate), transactionTime: text(tx.posRequestTime),
        type: text(tx.type), externalReferenceId: text(tx.externalRefId),
        invoiceNumber: text(tx.invoiceNumber), voidFlag: text(tx.voidFlag),
        amount: numeric(tx.amount, 'transaction amount'),
        tip: numeric(tx.tipAmount, 'transaction tip'), fee: numeric(tx.feeAmount, 'transaction fee')
      });
    }
  }
  const cashCount = count(batch.cash_payment?.cash_txn_count, 'cash transaction count');
  if (cashCount > 0) {
    if (!Array.isArray(batch.cash_payment.data) || batch.cash_payment.data.length !== cashCount) {
      throw failure('iPOSpays did not return complete cash details. No partial report was produced.');
    }
    for (const tx of batch.cash_payment.data) {
      rows.push({
        batchDate, batchNumber: text(batch.batch_number), profile: '', paymentMethod: 'Cash',
        transactionId: text(tx.transactionId), transactionDate: text(tx.txDate),
        transactionTime: text(tx.txTime), type: text(tx.txName),
        externalReferenceId: '', invoiceNumber: text(tx.invoiceNumber), voidFlag: '',
        amount: numeric(tx.totalAmount, 'cash amount'),
        tip: numeric(tx.onlyTipAmt, 'cash tip'), fee: numeric(tx.serviceFee, 'cash fee')
      });
    }
  }
  const alternativeCount = count(batch.alter_payments?.alter_txn_count, 'alternative payment count');
  const transactionCount = count(batch.total_transactions, 'batch transaction count');
  if (rows.length + alternativeCount !== transactionCount) {
    throw failure('iPOSpays detail counts do not match the batch total. No partial report was produced.');
  }
  return {
    rows,
    summary: {
      batchDate, batchNumber: text(batch.batch_number), status: text(batch.batch_status),
      transactionCount,
      amount: numeric(batch.batch_total, 'batch total'), tip: numeric(batch.total_tip, 'batch tip'),
      fee: numeric(batch.total_fee, 'batch fee'), alternativeCount
    }
  };
}

function createReportService(config, fetchImpl) {
  const suffix = config.environment === 'production' ? 'com' : 'tech';
  return async (start, end) => {
    const dates = dateRange(start, end);
    if (!config.apiKey || !config.secretKey || !config.tpn) {
      throw failure('Configure IPOS_API_KEY, IPOS_SECRET_KEY and IPOS_TPN on the server before generating reports.', 503);
    }
    const signal = AbortSignal.timeout(60000);
    try {
      const auth = await readJson(await fetchImpl(`https://auth.ipospays.${suffix}/v1/authenticate-token`, {
        method: 'POST',
        headers: { apiKey: config.apiKey, secretKey: config.secretKey, jwtTokenExpiryMinutes: '5' },
        signal
      }));
      if (auth.responseCode !== '00' || typeof auth.token !== 'string' || !auth.token) {
        throw failure('iPOSpays authentication failed. Check the server credentials and account permissions.');
      }
      const transactions = [];
      const batches = [];
      for (const batchDate of dates) {
        const result = await readJson(await fetchImpl(`https://payment.ipospays.${suffix}/api/v1/batch-report`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', token: auth.token },
          body: JSON.stringify({ merchantId: config.tpn, batchDate }), signal
        }));
        if (!Array.isArray(result)) throw failure('Unexpected iPOSpays batch response. No partial report was produced.');
        for (const batch of result) {
          const normalized = normalizeBatch(batch, batchDate);
          if (transactions.length + normalized.rows.length > 50000) {
            throw failure('Report exceeds 50,000 rows. Select fewer batch dates.');
          }
          transactions.push(...normalized.rows);
          batches.push(normalized.summary);
        }
      }
      const totals = batches.reduce((sum, batch) => ({
        transactionCount: sum.transactionCount + batch.transactionCount,
        amount: sum.amount + batch.amount, tip: sum.tip + batch.tip,
        fee: sum.fee + batch.fee, alternativeCount: sum.alternativeCount + batch.alternativeCount
      }), { transactionCount: 0, amount: 0, tip: 0, fee: 0, alternativeCount: 0 });
      return {
        start, end, environment: config.environment, transactions, batches, totals,
        coverage: 'Closed batches by batch date, not transaction date. Card and cash details only. Batch totals also include alternative payments. Values use API-supplied monetary units; currency is not inferred.',
        warnings: totals.alternativeCount > 0
          ? [`${totals.alternativeCount} alternative payments are included in batch totals but unavailable in itemized detail.`] : []
      };
    } catch (error) {
      if (error.expose) throw error;
      if (signal.aborted) throw failure('iPOSpays report timed out. Select fewer batch dates and try again.', 504);
      console.error('iPOSpays request failed:', error.name);
      throw failure('Could not reach iPOSpays. No partial report was produced.');
    }
  };
}

function transactionColumns(tx) {
  return {
    'Batch Date': tx.batchDate, 'Batch Number': tx.batchNumber, Profile: tx.profile,
    'Payment Method': tx.paymentMethod, 'Transaction Id': tx.transactionId,
    'Transaction Date': tx.transactionDate, 'Transaction Time': tx.transactionTime,
    Type: tx.type, 'External Reference Id': tx.externalReferenceId,
    'Invoice Number': tx.invoiceNumber, 'Void Flag': tx.voidFlag,
    Amount: tx.amount, Tip: tx.tip, Fee: tx.fee
  };
}

function reportWorkbook(report) {
  const workbook = XLSX.utils.book_new();
  const rows = report.transactions.map(transactionColumns);
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows, {
    header: Object.keys(transactionColumns({}))
  }), 'Transactions');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(report.batches), 'Batches');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet([{
    'Start batch date': report.start, 'End batch date': report.end,
    Environment: report.environment, ...report.totals,
    Coverage: report.coverage, Warnings: report.warnings.join(' ')
  }]), 'Summary');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { createReportService, reportWorkbook, dateRange };
