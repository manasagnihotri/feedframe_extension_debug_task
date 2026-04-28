// ============================================
// FeedFrame Backend - MongoDB API
// ============================================

const express = require('express');
const { MongoClient } = require('mongodb');
const cors = require('cors');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Data model:
// 1) interaction_events: append-only event log (idempotent by event_id)
// 2) interaction_states: latest toggle state by session/post/family

// ========== Middleware ==========
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// ========== MongoDB Connection ==========
const uri = process.env.MONGODB_URI;
const client = new MongoClient(uri);

let db;
let isConnected = false;
let collectionsReady = false;

async function connectDB() {
  if (isConnected) return;
  
  try {
    await client.connect();
    db = client.db('feedframe');
    isConnected = true;
    console.log(' Connected to MongoDB Atlas');
  } catch (error) {
    console.error(' MongoDB connection failed:', error);
    throw error;
  }
}

async function ensureCollections() {
  if (collectionsReady) return;

  const events = db.collection('interaction_events');
  const states = db.collection('interaction_states');

  await Promise.all([
    events.createIndex({ event_id: 1 }, { unique: true }),
    events.createIndex({ timestamp: -1 }),
    events.createIndex({ session_id: 1, post_id: 1 }),
    states.createIndex(
      { session_id: 1, post_id: 1, interaction_family: 1 },
      { unique: true }
    ),
    states.createIndex({ current_state: 1, interaction_family: 1 })
  ]);

  collectionsReady = true;
}

// Connect on startup
connectDB();

// ========== API Endpoints ==========

// Health check
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    message: 'FeedFrame API is running',
    mongoConnected: isConnected
  });
});

// Test MongoDB connection
app.get('/api/test', async (req, res) => {
  try {
    await connectDB();
    await ensureCollections();
    const eventCount = await db.collection('interaction_events').countDocuments();
    const stateCount = await db.collection('interaction_states').countDocuments();
    
    res.json({
      success: true,
      message: 'MongoDB connection works!',
      documentsCount: eventCount,
      stateDocumentsCount: stateCount
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Save interaction data (batch)
app.post('/api/interactions', async (req, res) => {
  try {
    await connectDB();
    await ensureCollections();
    
    const data = req.body;
    
    // Validate data
    if (!data || !Array.isArray(data)) {
      return res.status(400).json({ 
        success: false,
        error: 'Invalid data format. Expected array.' 
      });
    }
    
    if (data.length === 0) {
      return res.status(400).json({ 
        success: false,
        error: 'Empty data array' 
      });
    }
    
    const nowIso = new Date().toISOString();
    const eventsCollection = db.collection('interaction_events');
    const statesCollection = db.collection('interaction_states');

    const normalized = data.map((item) => ({
      ...item,
      event_id: item.event_id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      timestamp: item.timestamp || nowIso,
      server_received_at: nowIso
    }));

    const eventOps = normalized.map((item) => ({
      updateOne: {
        filter: { event_id: item.event_id },
        update: { $setOnInsert: item },
        upsert: true
      }
    }));

    const eventResult = await eventsCollection.bulkWrite(eventOps, { ordered: false });

    const stateOps = normalized
      .filter((item) =>
        item.action === 'post_interaction' &&
        ['like', 'repost', 'bookmark'].includes(item.interaction_family)
      )
      .map((item) => {
        const eventTime = new Date(item.timestamp);
        const isValidTime = !Number.isNaN(eventTime.getTime());
        const safeTime = isValidTime ? eventTime : new Date();
        const currentState = typeof item.new_state === 'boolean' ? item.new_state : false;

        return {
          updateOne: {
            filter: {
              session_id: item.session_id || 'unknown_session',
              post_id: item.post_id || 'unknown_post',
              interaction_family: item.interaction_family,
              $or: [
                { last_changed_at: { $exists: false } },
                { last_changed_at: { $lte: safeTime.toISOString() } }
              ]
            },
            update: {
              $set: {
                current_state: currentState,
                last_event_id: item.event_id,
                last_changed_at: safeTime.toISOString()
              },
              $setOnInsert: {
                first_changed_at: safeTime.toISOString()
              },
              $inc: { change_count: 1 }
            },
            upsert: true
          }
        };
      });

    let stateResult = { upsertedCount: 0, modifiedCount: 0, matchedCount: 0 };
    if (stateOps.length > 0) {
      stateResult = await statesCollection.bulkWrite(stateOps, { ordered: false });
    }
    
    const eventsInserted = (eventResult.upsertedCount || 0);
    const statesUpdated = (stateResult.upsertedCount || 0) + (stateResult.modifiedCount || 0);
    console.log(`Saved interactions: eventsInserted=${eventsInserted}, statesUpdated=${statesUpdated}`);
    
    res.json({
      success: true,
      insertedCount: eventsInserted,
      eventsInserted,
      statesUpdated,
      message: `Successfully processed ${normalized.length} interaction payloads`
    });
    
  } catch (error) {
    console.error(' Insert error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Failed to save data',
      details: error.message 
    });
  }
});

// Get statistics
app.get('/api/stats', async (req, res) => {
  try {
    await connectDB();
    await ensureCollections();
    
    const eventsCollection = db.collection('interaction_events');
    const statesCollection = db.collection('interaction_states');
    
    const [total, byAction, byInteractionType, netByFamily, recentSessions] = await Promise.all([
      // Total documents
      eventsCollection.countDocuments(),
      
      // Group by action
      eventsCollection.aggregate([
        { $group: { _id: '$action', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]).toArray(),
      
      // Group by interaction type
      eventsCollection.aggregate([
        { $match: { action: 'post_interaction' } },
        { $group: { _id: '$interaction_type', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]).toArray(),

      statesCollection.aggregate([
        { $match: { current_state: true } },
        { $group: { _id: '$interaction_family', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]).toArray(),
      
      // Recent sessions
      eventsCollection.aggregate([
        { $match: { action: 'session_end' } },
        { $sort: { timestamp: -1 } },
        { $limit: 10 }
      ]).toArray()
    ]);
    
    res.json({
      success: true,
      stats: {
        total,
        byAction,
        byInteractionType,
        netByFamily,
        recentSessions
      }
    });
    
  } catch (error) {
    console.error(' Stats error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Failed to get stats' 
    });
  }
});

// Get recent interactions
app.get('/api/interactions/recent', async (req, res) => {
  try {
    await connectDB();
    await ensureCollections();
    
    const limit = parseInt(req.query.limit) || 50;
    const collection = db.collection('interaction_events');
    
    const recent = await collection
      .find()
      .sort({ timestamp: -1 })
      .limit(limit)
      .toArray();
    
    res.json({
      success: true,
      count: recent.length,
      data: recent
    });
    
  } catch (error) {
    console.error(' Recent fetch error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Failed to fetch recent interactions' 
    });
  }
});

app.get('/api/interactions/state', async (req, res) => {
  try {
    await connectDB();
    await ensureCollections();

    const query = {};
    if (req.query.session_id) query.session_id = req.query.session_id;
    if (req.query.post_id) query.post_id = req.query.post_id;
    if (req.query.interaction_family) query.interaction_family = req.query.interaction_family;

    const data = await db.collection('interaction_states')
      .find(query)
      .sort({ last_changed_at: -1 })
      .limit(parseInt(req.query.limit) || 200)
      .toArray();

    res.json({
      success: true,
      count: data.length,
      data
    });
  } catch (error) {
    console.error('State fetch error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch interaction states'
    });
  }
});

// ========== National Safety Alerts ==========
const axios = require('axios');
const cheerio = require('cheerio');

app.get('/api/national-alerts', async (req, res) => {
  const limit = parseInt(req.query.limit) || 3;
  
  console.log(`Fetching national alerts (limit: ${limit})...`);
  
  try {
    // Fetch from all sources in parallel
    const [noaaAlerts, usgsAlerts, femaAlerts] = await Promise.allSettled([
      fetchNOAA(limit),
      fetchUSGS(limit),
      fetchFEMA(limit)
    ]);
    
    const alerts = {
      noaa: noaaAlerts.status === 'fulfilled' ? noaaAlerts.value : [],
      usgs: usgsAlerts.status === 'fulfilled' ? usgsAlerts.value : [],
      fema: femaAlerts.status === 'fulfilled' ? femaAlerts.value : []
    };
    
    const total = alerts.noaa.length + alerts.usgs.length + alerts.fema.length;
    console.log(`Total alerts: ${total} (NOAA: ${alerts.noaa.length}, USGS: ${alerts.usgs.length}, FEMA: ${alerts.fema.length})`);
    
    res.json({
      success: true,
      generatedAt: new Date().toISOString(),
      data: alerts
    });
    
  } catch (error) {
    console.error('National alerts error:', error.message);
    
    res.status(500).json({
      success: false,
      error: error.message,
      generatedAt: new Date().toISOString(),
      data: {
        noaa: [],
        usgs: [],
        fema: []
      }
    });
  }
});

// Fetch functions for safety alerts
async function fetchNOAA(limit) {
  try {
    console.log('  → Fetching NOAA alerts...');
    const response = await axios.get('https://www.weather.gov/alerts', {
      timeout: 5000,
      headers: { 
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });
    
    const $ = cheerio.load(response.data);
    const alerts = [];
    
    // Try multiple selectors for weather alerts
    $('.alert-item, .list-group-item, article').slice(0, limit * 2).each((i, el) => {
      const $el = $(el);
      const title = $el.find('.alert-title, h3, h4, strong').first().text().trim() ||
                   $el.find('a').first().text().trim();
      const link = $el.find('a').first().attr('href');
      
      if (title && title.length > 15 && !title.toLowerCase().includes('subscribe')) {
        alerts.push({
          source: 'NOAA',
          title: title.substring(0, 150),
          url: link && link.startsWith('http') ? link : `https://www.weather.gov${link || '/alerts'}`
        });
      }
    });
    
    console.log(`NOAA: ${alerts.length} alerts`);
    return alerts.slice(0, limit);
    
  } catch (error) {
    console.error('NOAA error:', error.message);
    return [];
  }
}

async function fetchUSGS(limit) {
  try {
    console.log('Fetching USGS earthquakes...');
    const response = await axios.get('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_month.geojson', {
      timeout: 5000
    });
    
    const features = response.data?.features || [];
    
    if (features.length === 0) {
      console.log('USGS: No significant earthquakes this month');
      return [];
    }
    
    const earthquakes = features.slice(0, limit).map(eq => ({
      source: 'USGS',
      title: `${eq.properties.place || 'Earthquake'} - Magnitude ${eq.properties.mag}`,
      url: eq.properties.url || 'https://earthquake.usgs.gov/'
    }));
    
    console.log(`USGS: ${earthquakes.length} earthquakes`);
    return earthquakes;
    
  } catch (error) {
    console.error('USGS error:', error.message);
    return [];
  }
}

async function fetchFEMA(limit) {
  try {
    console.log('Fetching FEMA updates...');
    const response = await axios.get('https://www.fema.gov/about/news-multimedia', {
      timeout: 5000,
      headers: { 
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });
    
    const $ = cheerio.load(response.data);
    const alerts = [];
    
    // Try multiple selectors for FEMA news
    $('.card__title, .news-title, h3, h4').slice(0, limit * 2).each((i, el) => {
      const $el = $(el);
      const title = $el.text().trim();
      const link = $el.closest('a').attr('href') || $el.find('a').attr('href');
      
      if (title && title.length > 15) {
        alerts.push({
          source: 'FEMA',
          title: title.substring(0, 150),
          url: link && link.startsWith('http') ? link : `https://www.fema.gov${link || '/about/news-multimedia'}`
        });
      }
    });
    
    console.log(`FEMA: ${alerts.length} updates`);
    return alerts.slice(0, limit);
    
  } catch (error) {
    console.error('FEMA error:', error.message);
    return [];
  }
}

// ========== Error Handling ==========
app.use((err, req, res, next) => {
  console.error('Server error:', err);
  res.status(500).json({
    success: false,
    error: 'Internal server error'
  });
});

// ========== Start Server ==========
app.listen(PORT, () => {
  console.log(` FeedFrame Backend running on port ${PORT}`);
  console.log(` Health check: http://localhost:${PORT}/health`);
  console.log(` Test endpoint: http://localhost:${PORT}/api/test`);
});

// ========== Graceful Shutdown ==========
process.on('SIGINT', async () => {
  console.log('\n Shutting down...');
  await client.close();
  process.exit(0);
});