import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { createServer as createViteServer } from "vite";
import path from "path";
import Database from "better-sqlite3";
import { fileURLToPath } from "url";
import fs from "fs";
import fetch from "node-fetch";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('UNHANDLED REJECTION at:', promise, 'reason:', reason);
});

async function startServer() {
  console.log("Starting server initialization...");
  try {
    const app = express();
    const httpServer = createServer(app);
    const io = new Server(httpServer, {
      cors: {
        origin: "*",
      },
    });

    const db = new Database("pms.db");
    db.pragma("journal_mode = WAL");

  // Initialize DB
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE,
      password TEXT,
      name TEXT,
      role TEXT
    );
    CREATE TABLE IF NOT EXISTS materials (
      id TEXT PRIMARY KEY,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS formulas (
      id TEXT PRIMARY KEY,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS inventory (
      id TEXT PRIMARY KEY,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS config (
      id TEXT PRIMARY KEY,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS consumption (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      orderId TEXT,
      batchId TEXT,
      materialId TEXT,
      materialName TEXT,
      targetWeight REAL,
      actualWeight REAL,
      variance REAL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Seed default users if empty
  const userCount = db.prepare("SELECT count(*) as count FROM users").get() as { count: number };
  if (userCount.count === 0) {
    db.prepare("INSERT INTO users (id, username, password, name, role) VALUES (?, ?, ?, ?, ?)").run('1', 'admin', 'admin123', 'مدير النظام', 'admin');
    db.prepare("INSERT INTO users (id, username, password, name, role) VALUES (?, ?, ?, ?, ?)").run('2', '2', '2', 'مستخدم التشغيل', 'operator');
    db.prepare("INSERT INTO users (id, username, password, name, role) VALUES (?, ?, ?, ?, ?)").run('3', 'qc', 'qc', 'إدارة الجودة', 'quality');
  }

  // Seed default config if empty
  const configCount = db.prepare("SELECT count(*) as count FROM config").get() as { count: number };
  if (configCount.count === 0) {
    const defaultConfig = {
      co: 'شركة الدقهلية للدواجن',
      fa: 'مصنع اعلاف دماص',
      de: 'إدارة الإنتاج',
      fc: 'PROD-P02-F05',
      fv: 'Ver.1',
      gsId: '1VLf0w7MRNhoZnEE-ip2YJYKYm5Kwi0DoReaWvH2GqZY',
      gsKey: 'AIzaSyAGtNpNM_Bh0BDH9Jrn56OqNlshKtT7hOA',
      gsUrl: 'https://script.google.com/macros/s/AKfycbx0fpGYmhMVj2zIDAKgqakqOzrx1yeui9QlciNYz4rGRbM8BXv0brrD45MB-lWIo6Qnxg/exec',
      autoSave: true
    };
    db.prepare("INSERT INTO config (id, data) VALUES (?, ?)").run('default', JSON.stringify(defaultConfig));
  } else {
    // Force update URL if it's the old one to assist the user
    const currentConfigData = db.prepare("SELECT data FROM config WHERE id = 'default'").get() as any;
    if (currentConfigData) {
      const currentConfig = JSON.parse(currentConfigData.data);
      const oldKeys = [
        "AKfycbxm14VPoLZD4t1g-u4LoinB3klTFpRyk3SeX-cSfMQ1OWryJctq26J8zTnupIOIKbB7",
        "AKfycbyktPK3ghKwykNNBs5SXyGpEEW06hkaBAFf71ygx5MMFLhwsBiLuHuRfcXbSBcb963ZfA",
        "AKfycbzO6neXwNbgtHuHcOphcmDjBhKb8hug-6XsNaXV63g6p1Z1oSBxwbkhLmWKH8tpou7zMg"
      ];
      if (currentConfig.gsUrl && (oldKeys.some(k => currentConfig.gsUrl.includes(k)) || currentConfig.gsUrl.includes("AKfycbzO6neXwNbgtHuHcOphcmDjBhKb8hug-6XsNaXV63g6p1Z1oSBxwbkhLmWKH8tpou7zMg"))) {
        currentConfig.gsUrl = "https://script.google.com/macros/s/AKfycbx0fpGYmhMVj2zIDAKgqakqOzrx1yeui9QlciNYz4rGRbM8BXv0brrD45MB-lWIo6Qnxg/exec";
        currentConfig.gsId = "1VLf0w7MRNhoZnEE-ip2YJYKYm5Kwi0DoReaWvH2GqZY";
        db.prepare("UPDATE config SET data = ? WHERE id = 'default'").run(JSON.stringify(currentConfig));
      }
    }
  }

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // API Routes
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Proxy for Google Sheets to avoid CORS and help debugging
  app.all("/api/v1/remote-relay", async (req, res) => {
    let url = req.query.url as string;
    
    // Support base64 encoded URL to bypass some WAF filters that block URLs in params
    if (req.query.u) {
      try {
        url = Buffer.from(req.query.u as string, 'base64').toString();
      } catch (e) {
        return res.status(400).json({ error: "Invalid encoded URL" });
      }
    } else if (req.method === 'POST' && req.body.url) {
      url = req.body.url;
    }

    if (!url || typeof url !== 'string' || !url.startsWith('http')) {
      return res.status(400).json({ error: "Missing or invalid target URL" });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      let targetMethod = req.method;
      // If POSTed just to wrap the URL, we might still want a GET from GS
      if (req.method === 'POST' && !req.body.payload && Object.keys(req.body).length <= 2) {
        targetMethod = 'GET';
      }

      console.log(`📡 Relay: ${req.method} -> ${targetMethod} | URL: ${url.substring(0, 60)}...`);
      
      const fetchOptions: any = {
        method: targetMethod,
        headers: { 
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        signal: controller.signal,
        redirect: 'follow'
      };

      if (targetMethod === 'POST') {
        fetchOptions.body = JSON.stringify(req.body.payload || req.body);
        fetchOptions.headers['Content-Type'] = 'application/json';
      }

      const response = await fetch(url, fetchOptions);
      const text = await response.text();
      const cleanText = text.trim();
      
      const isHtml = cleanText.startsWith('<') || 
                     cleanText.toLowerCase().includes('<!doctype html>') || 
                     cleanText.toLowerCase().includes('<html');

      if (isHtml) {
        console.warn(`⚠️ HTML from GS: ${cleanText.substring(0, 100)}`);
        
        let message = "تلقى النظام صفحة HTML بدلاً من JSON. تأكد من ضبط إعدادات النشر على Anyone.";
        if (cleanText.includes("doGet")) {
          message = "⚠️ خطأ في جوجل سكريبت: وظيفة doGet غير موجودة. تأكد من نسخ الكود بالكامل من الدليل.";
        } else if (cleanText.includes("Google Accounts") || cleanText.includes("Sign in")) {
          message = "⚠️ الرابط يتطلب تسجيل دخول. يجب ضبط خيارات النشر كـ Anyone وليس Only Myself.";
        } else if (cleanText.includes("Script error")) {
          message = "⚠️ خطأ داخلي في البرمجية (Script Error). راجع سجلات التنفيذ في جوجل.";
        }

        // Return 200 to avoid Nginx/WAF custom error page injection
        return res.json({ 
          error: "HTML_RECEIVED", 
          message,
          status: response.status,
          isHtml: true,
          preview: cleanText.substring(0, 1000)
        });
      }

      if (!response.ok) {
        return res.json({ 
          error: "REMOTE_ERROR", 
          message: `المصدر أعاد خطأ ${response.status}`,
          status: response.status,
          details: cleanText.substring(0, 500)
        });
      }

      try {
        const data = JSON.parse(cleanText);
        res.json(data);
      } catch (e) {
        console.error(`❌ Non-JSON:`, cleanText.substring(0, 100));
        res.json({ 
          error: "INVALID_JSON", 
          message: "الرد ليس بتنسيق JSON صالح.",
          preview: cleanText.substring(0, 500)
        });
      }
    } catch (err: any) {
      if (err.name === 'AbortError') {
        res.status(504).json({ error: "TIMEOUT", message: "انتهت مهلة الطلب (15 ثانية)." });
      } else {
        console.error("Relay error:", err.message);
        res.status(500).json({ error: "RELAY_FAILED", message: err.message });
      }
    } finally {
      clearTimeout(timeout);
    }
  });

  app.get("/api/data", (req, res) => {
    console.log("GET /api/data requested");
    try {
      const users = db.prepare("SELECT * FROM users").all();
      
      const safeParse = (data: string, fallback: any) => {
        try {
          return JSON.parse(data);
        } catch (e) {
          console.error("JSON Parse Error in DB data:", e);
          return fallback;
        }
      };

      const materials = db.prepare("SELECT * FROM materials").all().map((r: any) => safeParse(r.data, { id: r.id, error: 'invalid_json' }));
      const formulas = db.prepare("SELECT * FROM formulas").all().map((r: any) => safeParse(r.data, { id: r.id, error: 'invalid_json' }));
      const orders = db.prepare("SELECT * FROM orders").all().map((r: any) => safeParse(r.data, { id: r.id, error: 'invalid_json' }));
      const inventory = db.prepare("SELECT * FROM inventory").all().map((r: any) => safeParse(r.data, { id: r.id, error: 'invalid_json' }));
      const consumption = db.prepare("SELECT * FROM consumption").all();
      const configData = db.prepare("SELECT * FROM config WHERE id = 'default'").get() as any;
      const config = configData ? safeParse(configData.data, null) : null;

      res.json({ users, materials, formulas, orders, inventory, consumption, config });
    } catch (err: any) {
      console.error("API Data Error:", err);
      res.status(500).json({ error: err.message });
    }
  });
  
  app.post("/api/start-batch", (req, res) => {
    const { orderId, batchId } = req.body;
    try {
      db.transaction(() => {
        const orderData = db.prepare("SELECT data FROM orders WHERE id = ?").get(orderId) as any;
        if (!orderData) throw new Error("Order not found");
        const order = JSON.parse(orderData.data);
        
        const batch = order.batches.find((b: any) => b.id === batchId);
        if (!batch) throw new Error("Batch not found");
        
        batch.status = 'running';
        batch.startTime = new Date().toISOString();
        
        db.prepare("INSERT OR REPLACE INTO orders (id, data) VALUES (?, ?)").run(orderId, JSON.stringify(order));
        
        // Broadcast update
        const allOrders = db.prepare("SELECT * FROM orders").all().map((r: any) => JSON.parse(r.data));
        io.emit('remote_update', { type: 'orders', data: allOrders });
      })();
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/finish-batch", (req, res) => {
    const { orderId, batchId, actualWeights, operator, notes, actualWeight, role } = req.body;
    
    // Security Check
    if (role !== 'admin' && role !== 'quality') {
      return res.status(403).json({ error: "عذراً، يجب أن تكون مديراً أو في قسم الجودة لإنهاء الباتشة" });
    }
    
    try {
      db.transaction(() => {
        // 1. Get original order data
        const orderData = db.prepare("SELECT data FROM orders WHERE id = ?").get(orderId) as any;
        if (!orderData) throw new Error("Order not found");
        const order = JSON.parse(orderData.data);
        
        // 2. Find and update the batch
        const batchIndex = order.batches.findIndex((b: any) => b.id === batchId);
        if (batchIndex === -1) throw new Error("Batch not found");
        
        const batch = order.batches[batchIndex];
        batch.status = 'completed';
        batch.endTime = new Date().toISOString();
        batch.actualWeights = actualWeights;
        batch.operator = operator;
        batch.notes = notes;
        
        // Use provided actualWeight or calculate from actualWeights
        const calculatedTotal = Object.values(actualWeights as Record<string, number>).reduce((sum, v) => sum + v, 0);
        batch.actualWeight = actualWeight !== undefined ? actualWeight : calculatedTotal;
        
        // 3. Deduct from inventory & log consumption
        // We need the formula items to know target weights
        const formulaData = db.prepare("SELECT data FROM formulas WHERE id = ?").get(order.fmId) as any;
        const formula = JSON.parse(formulaData.data);
        
        for (const item of formula.items) {
          const target = item.w; // theoretical per batch
          const actual = actualWeights[item.mi] || 0;
          const variance = target > 0 ? ((actual - target) / target) * 100 : 0;
          
          // Log consumption
          db.prepare(`
            INSERT INTO consumption (orderId, batchId, materialId, materialName, targetWeight, actualWeight, variance)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(orderId, batchId, item.mi, item.mn, target, actual, variance);
          
          // Update inventory
          const invData = db.prepare("SELECT data FROM inventory WHERE id = ?").get(item.mi) as any;
          if (invData) {
            const inv = JSON.parse(invData.data);
            const currentStock = parseFloat(inv.stock || '0');
            inv.stock = (currentStock - actual).toFixed(3);
            db.prepare("INSERT OR REPLACE INTO inventory (id, data) VALUES (?, ?)").run(item.mi, JSON.stringify(inv));
          }
        }
        
        // 4. Check if all batches are completed to close the order
        const totalExpectedBatches = Math.ceil((order.qty * 1000) / order.bw);
        const completedBatches = order.batches.filter((b: any) => b.status === 'completed').length;
        
        if (completedBatches >= totalExpectedBatches) {
          order.status = 'completed';
          order.completedAt = new Date().toISOString();
        }

        // 5. Update order data
        db.prepare("INSERT OR REPLACE INTO orders (id, data) VALUES (?, ?)").run(orderId, JSON.stringify(order));
        
        // 6. Sync to Google Sheets if configured
        const configData = db.prepare("SELECT * FROM config WHERE id = 'default'").get() as any;
        if (configData) {
          const config = JSON.parse(configData.data);
          if (config.gsUrl) {
            const syncPayload = {
              action: 'log_consumption',
              orderId,
              batchId,
              runNumber: order.rn,
              formulaName: order.fmName,
              operator,
              timestamp: new Date().toISOString(),
              items: formula.items.map((item: any) => ({
                materialName: item.mn,
                targetWeight: item.w,
                actualWeight: actualWeights[item.mi] || 0,
                variance: item.w > 0 ? (((actualWeights[item.mi] || 0) - item.w) / item.w) * 100 : 0
              }))
            };

            console.log(`Syncing to Google Sheets URL: ${config.gsUrl}`);
            fetch(config.gsUrl, {
              method: 'POST',
              body: JSON.stringify(syncPayload),
              headers: { 'Content-Type': 'application/json' },
              redirect: 'follow'
            })
            .then(async r => {
              const text = await r.text();
              console.log(`Google Sheets Sync Response [${r.status}]: ${text}`);
            })
            .catch(err => console.error("Google Sheets Sync Connection Error:", err.message));
          }
        }

        // Summary for notification
        const batchTotalTarget = formula.items.reduce((sum: number, i: any) => sum + i.w, 0);
        const batchTotalActual = Object.values(actualWeights).reduce((sum: any, v: any) => sum + v, 0) as number;
        const batchVariance = batchTotalTarget > 0 ? ((batchTotalActual - batchTotalTarget) / batchTotalTarget) * 100 : 0;

        io.emit('batch_finished', {
          orderId,
          batchId,
          rn: order.rn,
          formulaName: order.fmName,
          totalVariance: batchVariance,
          operator,
          isOrderFinished: order.status === 'completed'
        });
        
        // Also emit remote_update for orders and inventory
        const allOrders = db.prepare("SELECT * FROM orders").all().map((r: any) => JSON.parse(r.data));
        const allInventory = db.prepare("SELECT * FROM inventory").all().map((r: any) => JSON.parse(r.data));
        io.emit('remote_update', { type: 'orders', data: allOrders });
        io.emit('remote_update', { type: 'inventory', data: allInventory });
      })();
      
      res.json({ success: true });
    } catch (error: any) {
      console.error("Finish batch error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/test-gs", async (req, res) => {
    // Redo using the relay logic for consistency
    const { url, payload } = req.body;
    try {
      const response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify(payload || { action: 'test', timestamp: new Date().toISOString() }),
        headers: { 
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        redirect: 'follow'
      });
      
      const text = await response.text();
      const isHtml = text.trim().startsWith('<') || text.toLowerCase().includes('<!doctype html>');
      
      if (isHtml) return res.status(403).json({ error: "HTML_RECEIVED", message: "الرابط يعمل ولكن يرسل صفحة HTML بدلاً من JSON." });
      res.json({ success: true, message: text });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Background Full Sync Relay Logic
  let syncTimeout: NodeJS.Timeout | null = null;

  async function pullFromGSOnStartup(retry = 0) {
    const maxRetries = 3;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    try {
      const configData = db.prepare("SELECT data FROM config WHERE id = 'default'").get() as any;
      if (!configData) return;
      const config = JSON.parse(configData.data);
      if (!config.gsUrl) return;

      const materialCount = db.prepare("SELECT count(*) as count FROM materials").get() as { count: number };
      const orderCount = db.prepare("SELECT count(*) as count FROM orders").get() as { count: number };
      
      // Only pull if DB is practically empty
      if (materialCount.count > 0 || orderCount.count > 0) return;

      console.log(`🚀 [Attempt ${retry + 1}] Server empty, pulling initial data from GS: ${config.gsUrl}`);
      
      const response = await fetch(config.gsUrl, {
        method: 'GET',
        headers: { 
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        signal: controller.signal,
        redirect: 'follow'
      });

      const text = await response.text();
      const cleanText = text.trim();

      if (!response.ok) {
        console.error(`❌ Google returned HTTP ${response.status} for URL: ${config.gsUrl}`);
        if (cleanText.includes("<!DOCTYPE html>")) {
           throw new Error(`خطأ من جوجل (${response.status}): يبدو أن هناك مشكلة في البرمجية (Script). يرجى التأكد من "نشر" الكود بشكل صحيح.`);
        }
        throw new Error(`جوجل أعاد خطأ HTTP ${response.status}: ${cleanText.substring(0, 100)}`);
      }
      
      if (cleanText.startsWith('<') || cleanText.toLowerCase().includes('<!doctype html>')) {
        console.warn(`⚠️ [Attempt ${retry + 1}] Received HTML from Google Sheets instead of JSON.`);
        console.warn(`   Preview: ${cleanText.substring(0, 200)}`);
        
        let hint = "تأكد من نشر برمجية جوجل (Deploy) كـ 'Anyone'.";
        if (cleanText.toLowerCase().includes('google-signin') || cleanText.toLowerCase().includes('service-login')) {
          hint = "⚠️ الرابط يتطلب تسجيل دخول. يجب عليك تغيير خيارات النشر (Deploy) إلى 'Anyone' بدلاً من 'Only Myself'.";
        } else if (cleanText.toLowerCase().includes('quota') || cleanText.toLowerCase().includes('limit exceeded')) {
          hint = "⚠️ تم تجاوز حصة الاستخدام اليومية لجوجل (Quota exceeded).";
        }
        
        throw new Error(hint);
      }

      let gsData: any;
      try {
        gsData = JSON.parse(cleanText);
      } catch (e) {
        console.error("❌ JSON Parse Error. First 100 chars:", cleanText.substring(0, 100));
        throw new Error("فشل تحويل بيانات جوجل إلى JSON. تأكد من صحة الرابط وبرمجية الـ Script.");
      }

      if (gsData && !gsData.error) {
        db.transaction(() => {
          if (gsData.users && gsData.users.length > 0) {
            const stmt = db.prepare("INSERT OR REPLACE INTO users (id, username, password, name, role) VALUES (?, ?, ?, ?, ?)");
            for (const u of gsData.users) stmt.run(u.id, u.username, u.password, u.name, u.role);
          }
          if (gsData.materials) {
            const stmt = db.prepare("INSERT OR REPLACE INTO materials (id, data) VALUES (?, ?)");
            for (const item of gsData.materials) stmt.run(item.id, JSON.stringify(item));
          }
          if (gsData.formulas) {
            const stmt = db.prepare("INSERT OR REPLACE INTO formulas (id, data) VALUES (?, ?)");
            for (const item of gsData.formulas) stmt.run(item.id, JSON.stringify(item));
          }
          if (gsData.orders) {
            const stmt = db.prepare("INSERT OR REPLACE INTO orders (id, data) VALUES (?, ?)");
            for (const item of gsData.orders) stmt.run(item.id, JSON.stringify(item));
          }
          if (gsData.inventory) {
            const stmt = db.prepare("INSERT OR REPLACE INTO inventory (id, data) VALUES (?, ?)");
            for (const item of gsData.inventory) stmt.run(item.id, JSON.stringify(item));
          }
        })();
        console.log("✅ Initial data pull from Google Sheets successful.");
      }
    } catch (err: any) {
      console.error(`❌ GS pull failed (Attempt ${retry + 1}):`, err.message);
      if (retry < maxRetries) {
        setTimeout(() => pullFromGSOnStartup(retry + 1), 5000 * (retry + 1));
      }
    }
  }

  const triggerAutoSync = async () => {
    if (syncTimeout) clearTimeout(syncTimeout);
    syncTimeout = setTimeout(async () => {
      try {
        const configData = db.prepare("SELECT * FROM config WHERE id = 'default'").get() as any;
        if (!configData) return;
        const config = JSON.parse(configData.data);
        if (!config.gsUrl) return;

        console.log("🔄 Background Sync: Relaying latest changes to Google Sheets...");
        
        const users = db.prepare("SELECT * FROM users").all();
        const materials = db.prepare("SELECT * FROM materials").all().map((r: any) => JSON.parse(r.data));
        const formulas = db.prepare("SELECT * FROM formulas").all().map((r: any) => JSON.parse(r.data));
        const orders = db.prepare("SELECT * FROM orders").all().map((r: any) => JSON.parse(r.data));
        const inventory = db.prepare("SELECT * FROM inventory").all().map((r: any) => JSON.parse(r.data));
        const consumption = db.prepare("SELECT * FROM consumption").all();
        const dbData = { users, materials, formulas, orders, inventory, consumption, config };

        await fetch(config.gsUrl, {
          method: 'POST',
          body: JSON.stringify({ action: 'full_sync', data: dbData }),
          headers: { 
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          },
          redirect: 'follow'
        });
        console.log(`✅ Background Sync: Successfully relayed data.`);
      } catch (err: any) {
        console.error("❌ Background Sync Error:", err.message);
      }
    }, 10000); // 10 second debounce
  };

  app.post("/api/sync", (req, res) => {
    const { type, data } = req.body;
    try {
      if (type === 'users') {
        const stmt = db.prepare("INSERT OR REPLACE INTO users (id, username, password, name, role) VALUES (?, ?, ?, ?, ?)");
        const ids = data.map((u: any) => u.id);
        db.transaction(() => {
          if (ids.length > 0) {
            const placeholders = ids.map(() => '?').join(',');
            db.prepare(`DELETE FROM users WHERE id NOT IN (${placeholders})`).run(...ids);
          } else {
            db.prepare("DELETE FROM users").run();
          }
          for (const u of data) {
            stmt.run(u.id, u.username, u.password, u.name, u.role);
          }
        })();
      } else if (type === 'config') {
        db.prepare("INSERT OR REPLACE INTO config (id, data) VALUES (?, ?)").run('default', JSON.stringify(data));
      } else {
        const table = type; // materials, formulas, orders, inventory
        const stmt = db.prepare(`INSERT OR REPLACE INTO ${table} (id, data) VALUES (?, ?)`);
        const ids = data.map((item: any) => item.id);
        db.transaction(() => {
          if (ids.length > 0) {
            const placeholders = ids.map(() => '?').join(',');
            db.prepare(`DELETE FROM ${table} WHERE id NOT IN (${placeholders})`).run(...ids);
          } else {
            db.prepare(`DELETE FROM ${table}`).run();
          }
          for (const item of data) {
            stmt.run(item.id, JSON.stringify(item));
          }
        })();
      }
      
      io.emit('remote_update', { type, data });
      triggerAutoSync(); // Trigger the relay to Google Sheets
      res.json({ success: true });
    } catch (error: any) {
      console.error("Sync error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vite middleware
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get("*", (req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    } else {
      console.warn("Dist path not found, falling back to Vite middleware (dev mode?)");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    }
  }

  const PORT = 3000;
  httpServer.listen(PORT, "0.0.0.0", async () => {
    console.log(`Server running on http://localhost:${PORT}`);
    
    // Initial pull from GS if empty
    await pullFromGSOnStartup();
    
    // Low-frequency safety sync
    setInterval(triggerAutoSync, 1000 * 60 * 10); 
  });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
}

startServer();
