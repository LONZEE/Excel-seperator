const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const archiver = require('archiver');
const path = require('node:path');
const session = require('express-session');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { loadConfig } = require('./lib/config');
const { openDatabase, SQLiteSessionStore } = require('./lib/database');
const { createAuthRouter, requireAdmin, isAuthenticated, asyncRoute } = require('./lib/auth');
const { createReportService, reportWorkbook } = require('./lib/reports');

function createApp(config, db, options = {}) {
  const app = express();
  const reports = createReportService(config.ipos, options.fetch || globalThis.fetch);

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

  app.disable('x-powered-by');
  if (config.production) app.set('trust proxy', 1);
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        'script-src': ["'self'", 'https://cdn.jsdelivr.net'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://fonts.googleapis.com'],
        'font-src': ["'self'", 'https://cdn.jsdelivr.net', 'https://fonts.gstatic.com'],
        'img-src': ["'self'", 'data:'],
        'connect-src': ["'self'", 'https://docs.google.com', 'https://script.google.com', 'https://*.googleusercontent.com'],
        'form-action': ["'self'"],
        'upgrade-insecure-requests': config.production ? [] : null
      }
    },
    strictTransportSecurity: config.production ? undefined : false
  }));
  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(session({
    name: 'admin.sid',
    secret: config.sessionSecret,
    store: new SQLiteSessionStore(db),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, secure: config.production, sameSite: 'strict', maxAge: 30 * 60 * 1000 }
  }));
  app.use(express.json({ limit: '16kb' }));
  app.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('Origin') !== config.origin) {
      return res.status(403).json({ error: 'Request origin is not allowed.' });
    }
    next();
  });
  app.use('/api/auth', createAuthRouter(db, config));
  const publicDir = path.join(__dirname, 'public');
  app.get('/login', (req, res) => {
    if (isAuthenticated(req)) return res.redirect('/');
    res.sendFile(path.join(publicDir, 'login.html'));
  });
  for (const asset of ['styles.css', 'login.js']) {
    app.get(`/${asset}`, (req, res) => res.sendFile(path.join(publicDir, asset)));
  }
  app.use((req, res, next) => {
    if (isAuthenticated(req)) return next();
    if (req.path.startsWith('/api/') || req.method !== 'GET') return requireAdmin(req, res, next);
    return res.redirect('/login');
  });

  const reportLimiter = rateLimit({
    windowMs: 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many report requests. Wait one minute and try again.' }
  });
  app.get('/api/reports/transactions', reportLimiter, asyncRoute(async (req, res) => {
    if (req.query.format && !['json', 'xlsx'].includes(req.query.format)) {
      return res.status(400).json({ error: 'Report format must be json or xlsx.' });
    }
    const report = await reports(req.query.start, req.query.end);
    if (req.query.format === 'xlsx') {
      res.attachment(`closed-batch-transactions_${report.start}_${report.end}.xlsx`);
      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      return res.send(reportWorkbook(report));
    }
    res.json(report);
  }));
  app.get('/reports', (req, res) => res.sendFile(path.join(publicDir, 'reports.html')));
  app.use(express.static(publicDir));

  function normalizeHeader(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  }

  function sanitizeFileName(value) {
    return String(value)
      .trim()
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 100) || 'missing_external_reference_id';
  }

  function normalizeExternalReferenceValue(value) {
    const raw = String(value || '').trim();

    if (!raw) {
      return {
        key: 'missing_external_reference_id',
        label: 'MISSING_EXTERNAL_REFERENCE_ID'
      };
    }

    const numericPattern = /^\d+(\.\d+)?$/;
    const label = numericPattern.test(raw) ? raw : raw.toLowerCase();

    return {
      key: raw.toLowerCase(),
      label
    };
  }

  function parseWorkbook(buffer) {
    const workbook = XLSX.read(buffer, { type: 'buffer' });

    if (!workbook.SheetNames.length) {
      throw new Error('Excel file has no sheets.');
    }

    const firstSheetName = workbook.SheetNames[0];
    const firstSheet = workbook.Sheets[firstSheetName];
    const rows = XLSX.utils.sheet_to_json(firstSheet, { defval: '' });

    if (!rows.length) {
      throw new Error('Excel sheet is empty.');
    }

    const headers = Object.keys(rows[0]);
    const targetHeader = headers.find((h) => {
      const normalized = normalizeHeader(h);
      return normalized === 'externalreferenceid' || normalized === 'externalreference';
    });

    if (!targetHeader) {
      throw new Error('Could not find a column named External Reference Id.');
    }

    return { rows, headers, targetHeader, firstSheetName };
  }

  app.post('/preview', upload.single('excelFile'), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'Please upload an Excel file.' });
    }

    try {
      const { rows, headers, targetHeader, firstSheetName } = parseWorkbook(req.file.buffer);
      const idGroups = new Map();

      for (const row of rows) {
        const normalized = normalizeExternalReferenceValue(row[targetHeader]);
        if (!idGroups.has(normalized.key)) {
          idGroups.set(normalized.key, { key: normalized.key, label: normalized.label, count: 0 });
        }
        idGroups.get(normalized.key).count += 1;
      }

      const externalReferenceIds = Array.from(idGroups.values()).sort((a, b) =>
        a.label.localeCompare(b.label)
      );

      return res.json({
        sheetName: firstSheetName,
        totalRows: rows.length,
        uniqueExternalReferenceIds: externalReferenceIds.length,
        targetHeader,
        headers,
        externalReferenceIds,
        rows
      });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  });

  app.post('/split', upload.single('excelFile'), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'Please upload an Excel file.' });
    }

    try {
      const { rows, targetHeader } = parseWorkbook(req.file.buffer);

      const grouped = new Map();

      for (const row of rows) {
        const normalized = normalizeExternalReferenceValue(row[targetHeader]);

        if (!grouped.has(normalized.key)) {
          grouped.set(normalized.key, {
            label: normalized.label,
            rows: []
          });
        }

        grouped.get(normalized.key).rows.push(row);
      }

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="split_by_external_reference_id.zip"'
      );

      const archive = archiver('zip', { zlib: { level: 9 } });
      archive.on('error', (err) => {
        res.status(500).end(`Zip creation failed: ${err.message}`);
      });

      archive.pipe(res);

      for (const group of grouped.values()) {
        const outWorkbook = XLSX.utils.book_new();
        const outSheet = XLSX.utils.json_to_sheet(group.rows);
        XLSX.utils.book_append_sheet(outWorkbook, outSheet, 'Rows');

        const outputBuffer = XLSX.write(outWorkbook, {
          type: 'buffer',
          bookType: 'xlsx'
        });

        const safeId = sanitizeFileName(group.label);
        archive.append(outputBuffer, { name: `${safeId}.xlsx` });
      }

      archive.finalize();
    } catch (error) {
      res.status(400).json({ error: `Failed to process file: ${error.message}` });
    }
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.status && error.status < 500) {
      return res.status(error.status).json({ error: error.expose ? error.message : 'Invalid request.' });
    }
    if (error instanceof multer.MulterError) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Request failed:', error.message);
    res.status(error.status || 500).json({ error: error.expose ? error.message : 'The server could not complete the request.' });
  });
  return app;
}

if (require.main === module) {
  try {
    const config = loadConfig();
    const db = openDatabase(config.dataDir);
    createApp(config, db).listen(config.port, () => {
      console.log(`Admin reporting tool listening on port ${config.port}`);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createApp };
