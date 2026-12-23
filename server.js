const express = require('express');
const cors = require('cors');
const { OpenAI } = require('openai');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const premium = require('./premium');

const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Configuración de OpenAI
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

// Cargar conocimiento
let systemPrompt = "";
try {
  systemPrompt = fs.readFileSync(path.join(__dirname, 'conocimiento.txt'), 'utf8');
} catch (err) {
  console.error("Advertencia: No se encontró el archivo conocimiento.txt.");
}

// ==========================================
// CONEXIÓN A MONGODB (BASE DE DATOS)
// ==========================================
mongoose.connect(process.env.MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
}).then(() => console.log('✅ Conectado exitosamente a la Base de Datos MongoDB'))
  .catch(err => console.error('❌ Error conectando a MongoDB:', err));

// Estructura de la Base de Datos para el límite de mensajes
const trackerSchema = new mongoose.Schema({
  identifier: { type: String, required: true, unique: true }, // Guarda la IP o la Huella del Dispositivo
  count: { type: Number, default: 0 },
  lastUsed: { type: Date, default: Date.now }
}, { bufferTimeoutMS: 1500 }); // If the database is down, don't hold every reply for 10 seconds
const Tracker = mongoose.model('Tracker', trackerSchema);

const FREE_LIMIT = 7;

// ==========================================
// PREMIUM (Stripe): unlock after checkout, or on another device
// ==========================================
function authorized(req) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : authHeader;
  return token === process.env.SECRET_TOKEN;
}

app.post('/api/premium/claim', async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ error: "No autorizado." });
  try {
    const found = await premium.claim(req.body && req.body.session_id);
    return found ? res.json(found) : res.status(404).json({ error: "NOT_PREMIUM" });
  } catch (e) {
    console.error("Premium claim failed:", e.message);
    return res.status(502).json({ error: "STRIPE_ERROR" });
  }
});

// The site calls this after someone proves they own the email with a login code.
app.post('/api/premium/email', async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ error: "No autorizado." });
  try {
    const pass = await premium.byEmail(req.body && req.body.email);
    return pass ? res.json({ pass }) : res.status(404).json({ error: "NOT_PREMIUM" });
  } catch (e) {
    console.error("Premium email check failed:", e.message);
    return res.status(502).json({ error: "STRIPE_ERROR" });
  }
});

app.post('/api/premium/restore', async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ error: "No autorizado." });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  if (premium.tooManyTries(ip)) return res.status(429).json({ error: "TOO_MANY_TRIES" });
  try {
    const pass = await premium.restore(req.body && req.body.email, req.body && req.body.last4);
    return pass ? res.json({ pass }) : res.status(404).json({ error: "NOT_PREMIUM" });
  } catch (e) {
    console.error("Premium restore failed:", e.message);
    return res.status(502).json({ error: "STRIPE_ERROR" });
  }
});

// ==========================================
// 1. RUTA PRINCIPAL DE CHAT 
// ==========================================
app.post('/api/chat', async (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : authHeader;

  if (token !== process.env.SECRET_TOKEN) {
    return res.status(401).json({ error: "No autorizado." });
  }

  // --- LÓGICA DE BLOQUEO INVULNERABLE EN MONGODB ---
  const deviceId = req.headers['x-device-id'] || 'unknown';
  // Premium comes from Stripe (premium.js), never from what the browser says about itself.
  const isPremium = await premium.isPremium(req.headers['x-premium-pass']);
  // The first address in x-forwarded-for is the visitor; Render adds its own after it.
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

  if (!isPremium) {
    try {
      // Buscar en la Base de Datos la computadora (deviceId) y la red WiFi (IP)
      let deviceRecord = await Tracker.findOne({ identifier: deviceId });
      let ipRecord = await Tracker.findOne({ identifier: ip });

      const deviceCount = deviceRecord ? deviceRecord.count : 0;
      const ipCount = ipRecord ? ipRecord.count : 0;

      // Si cualquiera de los dos ya gastó 7 mensajes, se rechaza inmediatamente
      if (ipCount >= FREE_LIMIT || (deviceId !== 'unknown' && deviceCount >= FREE_LIMIT)) {
        return res.status(403).json({ error: "FREE_TRIAL_EXCEEDED" });
      }

      // Si aún tienen saldo, sumar 1 mensaje y guardarlo en la Base de Datos
      if (deviceId !== 'unknown') {
        await Tracker.findOneAndUpdate(
          { identifier: deviceId },
          { $inc: { count: 1 }, lastUsed: Date.now() },
          { upsert: true, new: true }
        );
      }
      await Tracker.findOneAndUpdate(
        { identifier: ip },
        { $inc: { count: 1 }, lastUsed: Date.now() },
        { upsert: true, new: true }
      );

    } catch (dbError) {
      console.error("Error consultando Base de Datos:", dbError);
    }
  }
  // ------------------------------------------------------------------------

  try {
    const userMessages = req.body.messages || [];
    const messages = [
      { role: "system", content: systemPrompt },
      ...userMessages
    ];

    const stream = await openai.chat.completions.create({
      model: "gpt-4o",
      messages: messages,
      stream: true,
      max_tokens: 2000, 
    });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content || "";
      if (content) {
        res.write(`data: ${JSON.stringify({ text: content })}\n\n`);
      }
    }
    res.write('data: [DONE]\n\n');
    res.end();

  } catch (error) {
    console.error("Error en /api/chat:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: error.message || "Error procesando el chat." });
    }
  }
});

// ==========================================
// 2. RUTA PARA EL MICRÓFONO (WHISPER)
// ==========================================
app.post('/api/transcribe', async (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : authHeader;

  if (token !== process.env.SECRET_TOKEN) {
    return res.status(401).json({ error: "No autorizado." });
  }

  let filePath = null;
  try {
    const audioBase64 = req.body.audio;
    if (!audioBase64) return res.status(400).json({ error: 'No se recibió audio' });

    const base64Data = audioBase64.split(',')[1]; 
    const buffer = Buffer.from(base64Data, 'base64');
    
    filePath = path.join(__dirname, `temp_audio_${Date.now()}_${Math.random().toString(36).slice(2)}.webm`);
    fs.writeFileSync(filePath, buffer);

    const transcription = await openai.audio.transcriptions.create({
      file: fs.createReadStream(filePath),
      model: "whisper-1",
    });

    res.json({ text: transcription.text });

  } catch (error) {
    console.error("Error en la transcripción:", error.message);
    res.status(500).json({ error: "Error procesando el audio." });
  } finally {
    // The recording is deleted even when transcription fails, so no voice is left on the server.
    if (filePath) fs.unlink(filePath, () => {});
  }
});

// ==========================================
// 3. RUTA TEXT TO SPEECH (TTS)
// ==========================================
app.post('/api/tts', async (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : authHeader;

  if (token !== process.env.SECRET_TOKEN) {
    return res.status(401).json({ error: "No autorizado." });
  }

  try {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: "No text provided" });

    const cleanText = text.replace(/[*#_`>]/g, '');

    const mp3 = await openai.audio.speech.create({
      model: "tts-1",
      voice: "onyx", 
      input: cleanText,
    });

    const buffer = Buffer.from(await mp3.arrayBuffer());
    
    res.set('Content-Type', 'audio/mpeg');
    res.send(buffer);
    
  } catch (error) {
    console.error("Error en TTS:", error);
    res.status(500).json({ error: "Failed to generate speech" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor del AGA Coach corriendo en el puerto ${PORT}`);
});
