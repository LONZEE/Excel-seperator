const reportForm = document.getElementById('reportForm');
const reportStatus = document.getElementById('reportStatus');
const reportResults = document.getElementById('reportResults');
const exportButton = document.getElementById('exportReport');
const generateButton = document.getElementById('generateReport');
let currentReport;
let sessionReady = false;

const today = new Date();
const localDate = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
document.getElementById('startDate').value = localDate;
document.getElementById('endDate').value = localDate;
generateButton.disabled = true;

fetch('/api/auth/session').then(async (response) => {
  const session = await response.json();
  if (!response.ok) throw new Error(session.error || 'Could not check the session.');
  if (!session.authenticated) {
    window.location.replace('/login');
    return;
  }
  document.getElementById('environmentLabel').textContent = `${session.environment} reporting`;
  sessionReady = true;
  generateButton.disabled = false;
}).catch((error) => { reportStatus.textContent = error.message; });

function reportUrl(format, dates) {
  return `/api/reports/transactions?${new URLSearchParams({ ...dates, format })}`;
}

async function checkedResponse(url) {
  const response = await fetch(url);
  if (response.status === 401) {
    window.location.replace('/login');
    throw new Error('Your session expired. Sign in again.');
  }
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.error || 'Report request failed.');
  }
  return response;
}

for (const input of reportForm.querySelectorAll('input')) {
  input.addEventListener('change', () => {
    currentReport = null;
    exportButton.disabled = true;
    reportResults.hidden = true;
    reportStatus.textContent = 'Dates changed. Generate a new report.';
  });
}

reportForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!sessionReady) return;
  generateButton.disabled = true;
  exportButton.disabled = true;
  currentReport = null;
  reportResults.hidden = true;
  document.getElementById('reportRows').replaceChildren();
  reportStatus.textContent = 'Loading closed batches from iPOSpays...';
  const dates = {
    start: document.getElementById('startDate').value,
    end: document.getElementById('endDate').value
  };
  for (const input of reportForm.querySelectorAll('input')) input.disabled = true;
  try {
    const response = await checkedResponse(reportUrl('json', dates));
    const report = await response.json();
    const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
    document.getElementById('reportSummary').textContent =
      `${report.batches.length} batches | ${report.totals.transactionCount} total batch transactions | ` +
      `Batch amount: ${amount.format(report.totals.amount)} | Tips: ${amount.format(report.totals.tip)} | Fees: ${amount.format(report.totals.fee)}`;
    document.getElementById('reportCoverage').textContent = report.coverage;
    document.getElementById('reportWarnings').textContent = report.warnings.join(' ');
    const fragment = document.createDocumentFragment();
    for (const tx of report.transactions.slice(0, 500)) {
      const row = document.createElement('tr');
      for (const field of ['batchDate', 'batchNumber', 'transactionDate', 'transactionId', 'paymentMethod',
        'type', 'externalReferenceId', 'voidFlag', 'amount', 'tip', 'fee']) {
        const cell = document.createElement('td');
        cell.textContent = typeof tx[field] === 'number' ? amount.format(tx[field]) : tx[field];
        row.appendChild(cell);
      }
      fragment.appendChild(row);
    }
    document.getElementById('reportRows').replaceChildren(fragment);
    document.getElementById('rowNotice').textContent = report.transactions.length
      ? `Showing ${Math.min(500, report.transactions.length)} of ${report.transactions.length} itemized rows. Excel includes all itemized rows, batch summaries, and coverage notes.`
      : 'No card or cash details were returned for these batch dates.';
    reportResults.hidden = false;
    reportStatus.textContent = report.batches.length ? 'Report loaded.' : 'No closed batches found for these dates.';
    currentReport = dates;
    exportButton.disabled = false;
  } catch (error) {
    reportStatus.textContent = error.message;
  } finally {
    generateButton.disabled = false;
    for (const input of reportForm.querySelectorAll('input')) input.disabled = false;
  }
});

exportButton.addEventListener('click', async () => {
  if (!currentReport) return;
  exportButton.disabled = true;
  generateButton.disabled = true;
  for (const input of reportForm.querySelectorAll('input')) input.disabled = true;
  reportStatus.textContent = 'Refreshing the same batch dates and creating Excel...';
  try {
    const response = await checkedResponse(reportUrl('xlsx', currentReport));
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `closed-batch-transactions_${currentReport.start}_${currentReport.end}.xlsx`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    reportStatus.textContent = 'Excel downloaded. It reflects the latest response for these batch dates.';
  } catch (error) {
    reportStatus.textContent = error.message;
  } finally {
    generateButton.disabled = false;
    exportButton.disabled = !currentReport;
    for (const input of reportForm.querySelectorAll('input')) input.disabled = false;
  }
});
