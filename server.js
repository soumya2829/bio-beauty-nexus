import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = process.env.PORT || 3000;
const AUTH_SECRET = process.env.AUTH_SECRET || process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const SESSIONS = new Map();
const REVOKED_TOKENS = new Set();

const DEFAULT_LOCAL_DB_PATH = path.join(__dirname, 'data', 'database.json');
const LEGACY_BACKEND_DB_PATH = path.join(__dirname, 'bbn-backend', 'data', 'database.json');
const CATALOG_SEED_PATH = path.join(__dirname, 'data', 'catalog.seed.json');

function resolvePrimaryDbPath() {
  if (process.env.DB_PATH && process.env.DB_PATH.trim()) {
    return path.resolve(process.env.DB_PATH.trim());
  }
  if (process.env.DATA_DIR && process.env.DATA_DIR.trim()) {
    return path.join(path.resolve(process.env.DATA_DIR.trim()), 'database.json');
  }
  if (process.env.RENDER && fs.existsSync('/var/data')) {
    return '/var/data/database.json';
  }
  return DEFAULT_LOCAL_DB_PATH;
}

const PRIMARY_DB_PATH = resolvePrimaryDbPath();
const USE_CUSTOM_DB_PATH = Boolean(
  (process.env.DB_PATH && process.env.DB_PATH.trim()) ||
  (process.env.DATA_DIR && process.env.DATA_DIR.trim()) ||
  (process.env.RENDER && fs.existsSync('/var/data'))
);

function signTokenPayload(payloadB64) {
  return crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(payloadB64)
    .digest('base64url');
}

function generateUserToken(userId) {
  const payload = `${userId}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const signature = signTokenPayload(payloadB64);
  return `tok_${payloadB64}.${signature}`;
}

function verifyUserToken(token, db) {
  if (!token || typeof token !== 'string') return null;
  const clean = token.replace(/^Bearer\s+/i, '').trim();
  if (!clean || REVOKED_TOKENS.has(clean)) return null;

  if (SESSIONS.has(clean)) {
    const uid = SESSIONS.get(clean);
    return db.users.find(u => u.id === uid) || null;
  }

  if (clean.startsWith('tok_') && clean.includes('.')) {
    try {
      const dotIdx = clean.indexOf('.');
      const payloadB64 = clean.slice(4, dotIdx);
      const signature = clean.slice(dotIdx + 1);
      const expectedSig = signTokenPayload(payloadB64);

      const sigBuf = Buffer.from(signature, 'utf8');
      const expBuf = Buffer.from(expectedSig, 'utf8');
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return null;
      }

      const decoded = Buffer.from(payloadB64, 'base64url').toString('utf8');
      const [uid] = decoded.split(':');
      if (uid) {
        const user = db.users.find(u => u.id === uid);
        if (user) {
          SESSIONS.set(clean, uid);
          return user;
        }
      }
    } catch (e) {}
  }
  return null;
}

function getAuthenticatedUser(req, payload = {}) {
  const db = getDatabase();
  const authHeader = req.headers.authorization || req.headers['x-auth-token'] || '';
  const token = authHeader || payload.token;
  if (token) {
    const user = verifyUserToken(token, db);
    if (user) return user;
    return null;
  }
  return null;
}

function hashPassword(password) {
  return crypto
    .createHash('sha256')
    .update(String(password), 'utf8')
    .digest('hex');
}

function verifyPassword(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || !plainPassword || typeof storedHash !== 'string' || !storedHash) {
    return false;
  }
  const inputHash = hashPassword(plainPassword).toLowerCase();
  const normalizedStored = storedHash.trim().toLowerCase();
  const a = Buffer.from(inputHash, 'utf8');
  const b = Buffer.from(normalizedStored, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizeDbShape(parsed = {}) {
  return {
    users: Array.isArray(parsed.users) ? parsed.users : [],
    ingredients: Array.isArray(parsed.ingredients) ? parsed.ingredients : [],
    products: Array.isArray(parsed.products) ? parsed.products : [],
    analysisHistory: Array.isArray(parsed.analysisHistory) ? parsed.analysisHistory : [],
    hairAnalysisHistory: Array.isArray(parsed.hairAnalysisHistory) ? parsed.hairAnalysisHistory : [],
    dietaryPlans: Array.isArray(parsed.dietaryPlans) ? parsed.dietaryPlans : [],
    proposedRoutines: (parsed.proposedRoutines && typeof parsed.proposedRoutines === 'object') ? parsed.proposedRoutines : {}
  };
}

function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw || !raw.trim()) return null;
    return normalizeDbShape(JSON.parse(raw));
  } catch (err) {
    console.error('Error reading JSON from ' + filePath + ':', err.message);
    return null;
  }
}

function parseBootstrapUsersEnv() {
  const rawEnv = (process.env.BOOTSTRAP_USERS_JSON || process.env.SEED_USERS_JSON || '').trim();
  if (!rawEnv) return [];
  try {
    let jsonStr = rawEnv;
    if (!jsonStr.startsWith('[') && !jsonStr.startsWith('{')) {
      jsonStr = Buffer.from(rawEnv, 'base64').toString('utf8');
    }
    const parsed = JSON.parse(jsonStr);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.users) ? parsed.users : []);
    return list.filter(u => u && typeof u.email === 'string' && u.email.trim());
  } catch (err) {
    console.error('Warning: Invalid BOOTSTRAP_USERS_JSON / SEED_USERS_JSON environment variable:', err.message);
    return [];
  }
}

function initializeDatabase() {
  let db = readJsonFileSafe(PRIMARY_DB_PATH);
  let source = 'existing';

  if (!db) {
    // Non-destructive migration from local/legacy paths if primary does not exist yet
    const fallbackCandidates = USE_CUSTOM_DB_PATH
      ? [DEFAULT_LOCAL_DB_PATH, LEGACY_BACKEND_DB_PATH]
      : [LEGACY_BACKEND_DB_PATH];

    for (const candidate of fallbackCandidates) {
      const migrated = readJsonFileSafe(candidate);
      if (migrated) {
        db = migrated;
        source = `migrated from ${candidate}`;
        break;
      }
    }
  }

  if (!db) {
    const seed = readJsonFileSafe(CATALOG_SEED_PATH);
    db = seed || normalizeDbShape({});
    source = seed ? 'catalog.seed.json' : 'empty-default';
  } else {
    // Non-destructively backfill catalog if empty while preserving all users and history
    const seed = readJsonFileSafe(CATALOG_SEED_PATH);
    if (seed) {
      let catalogBackfilled = false;
      if (db.ingredients.length === 0 && seed.ingredients.length > 0) {
        db.ingredients = seed.ingredients;
        catalogBackfilled = true;
      }
      if (db.products.length === 0 && seed.products.length > 0) {
        db.products = seed.products;
        catalogBackfilled = true;
      }
      if (db.dietaryPlans.length === 0 && seed.dietaryPlans.length > 0) {
        db.dietaryPlans = seed.dietaryPlans;
        catalogBackfilled = true;
      }
      if (Object.keys(db.proposedRoutines).length === 0 && Object.keys(seed.proposedRoutines).length > 0) {
        db.proposedRoutines = seed.proposedRoutines;
        catalogBackfilled = true;
      }
      if (catalogBackfilled) {
        saveDatabase(db);
      }
    }
  }

  // Merge optional env-provided users non-destructively (never overwrite existing users)
  const bootstrapUsers = parseBootstrapUsersEnv();
  let addedBootstrapUsers = 0;
  for (const bu of bootstrapUsers) {
    const normalizedEmail = bu.email.trim().toLowerCase();
    const exists = db.users.some(u => (u.email || '').trim().toLowerCase() === normalizedEmail);
    if (!exists && (bu.passwordHash || bu.password)) {
      db.users.push({
        id: bu.id || ('usr_' + Date.now() + '_' + addedBootstrapUsers),
        name: (bu.name || normalizedEmail.split('@')[0]).trim(),
        email: normalizedEmail,
        passwordHash: bu.passwordHash ? String(bu.passwordHash) : hashPassword(bu.password),
        skinType: bu.skinType || 'Combination',
        hairType: bu.hairType || 'Type 2 Wavy',
        ...(bu.primaryGoal ? { primaryGoal: bu.primaryGoal } : {}),
        ...(bu.sensitivityLevel ? { sensitivityLevel: bu.sensitivityLevel } : {}),
        ...(bu.climate ? { climate: bu.climate } : {}),
        createdAt: bu.createdAt || new Date().toISOString()
      });
      addedBootstrapUsers++;
    }
  }

  if (!fs.existsSync(PRIMARY_DB_PATH) || addedBootstrapUsers > 0) {
    saveDatabase(db);
  }

  console.log(`📦 Database initialized at ${PRIMARY_DB_PATH} (source: ${source}, users: ${db.users.length}, products: ${db.products.length}${addedBootstrapUsers > 0 ? `, bootstrapped: +${addedBootstrapUsers}` : ''})`);
  if (process.env.RENDER && !USE_CUSTOM_DB_PATH) {
    console.warn('⚠️  Running on Render without DB_PATH/DATA_DIR persistent disk. New registrations will be stored on ephemeral storage unless a Render Persistent Disk or BOOTSTRAP_USERS_JSON is configured.');
  }
  return db;
}

function getDatabase() {
  const primary = readJsonFileSafe(PRIMARY_DB_PATH);
  if (primary) return primary;

  if (!USE_CUSTOM_DB_PATH) {
    const legacy = readJsonFileSafe(LEGACY_BACKEND_DB_PATH);
    if (legacy) return legacy;
  }

  return normalizeDbShape(readJsonFileSafe(CATALOG_SEED_PATH) || {});
}

function saveDatabase(db) {
  let saved = false;
  const content = JSON.stringify(normalizeDbShape(db), null, 2);

  try {
    const dir = path.dirname(PRIMARY_DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(PRIMARY_DB_PATH, content, 'utf-8');
    saved = true;
  } catch (err) {
    console.error('Error saving database to ' + PRIMARY_DB_PATH + ':', err);
  }

  // Keep local legacy mirror in sync only when running locally and bbn-backend/data exists
  if (!USE_CUSTOM_DB_PATH && fs.existsSync(path.dirname(LEGACY_BACKEND_DB_PATH))) {
    try {
      fs.writeFileSync(LEGACY_BACKEND_DB_PATH, content, 'utf-8');
    } catch (err) {
      console.error('Error syncing legacy database mirror:', err);
    }
  }

  return saved;
}

initializeDatabase();

// MIME types dictionary for static file serving
const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp'
};

// Simulation engine for AI Skin Analysis based on full image buffer, questionnaire & user profile
function analyzeBeautyImage(imageData, questionnaire = {}, presetMode = null, user = {}) {
  if (presetMode === 'poor_quality' || (!imageData && !presetMode)) {
    return {
      success: false,
      errorType: 'POOR_IMAGE_QUALITY',
      message: 'The uploaded image appears blurred, underexposed, or does not clearly show facial features. For the most accurate cosmetic observations, please take or upload a well-lit, front-facing selfie with neutral facial expression.'
    };
  }

  // 1. Full Image Buffer Analysis across whole byte stream (not just headers!)
  let byteStats = { mean: 128, contrast: 80, hash: 42, highFreq: 30 };
  if (typeof imageData === 'string' && imageData.length > 50) {
    const raw = imageData.replace(/^data:image\/\w+;base64,/, '');
    try {
      const buf = Buffer.from(raw, 'base64');
      if (buf.length > 100) {
        let sum = 0;
        let min = 255;
        let max = 0;
        let stride = Math.max(1, Math.floor(buf.length / 800));
        let count = 0;
        let highFreqDiff = 0;
        let prev = 0;
        let hash = 17;

        for (let i = 0; i < buf.length; i += stride) {
          const val = buf[i];
          sum += val;
          if (val < min) min = val;
          if (val > max) max = val;
          if (count > 0) highFreqDiff += Math.abs(val - prev);
          prev = val;
          hash = (hash * 33 + val) & 0xffff;
          count++;
        }
        const mean = count > 0 ? sum / count : 128;
        const contrast = max - min;
        byteStats = {
          mean,
          contrast,
          hash: Math.abs(hash),
          highFreq: count > 1 ? highFreqDiff / count : 30
        };
      }
    } catch (e) {
      console.warn('Image byte analysis fallback:', e.message);
    }
  }

  // 2. Personalize with User & Questionnaire Data
  const skinType = ((questionnaire.skinType || user.skinType || 'Combination') + '').trim();
  const mainConcern = ((questionnaire.mainConcern || user.primaryGoal || '') + '').trim();
  const sensitivity = ((questionnaire.sensitivity || user.sensitivityLevel || 'Mildly Sensitive') + '').trim();
  const climate = ((questionnaire.climate || user.climate || 'Temperate') + '').trim();
  const lifestyle = ((questionnaire.lifestyle || '') + '').trim();

  // User-specific biometric seed
  const userIdStr = (user.id || user.email || 'user_guest');
  let userSeed = 0;
  for (let i = 0; i < userIdStr.length; i++) {
    userSeed = (userSeed * 31 + userIdStr.charCodeAt(i)) % 997;
  }
  const varianceSeed = (userSeed + (byteStats.hash % 400)) % 1000;
  const jitter = (factor) => ((varianceSeed * factor) % 7) - 3; // -3 to +3 jitter

  // 3. Biometric Scores based on Skin Type, Concern, Sensitivity & Image Metrics
  let hydrationScore = 74;
  if (skinType.toLowerCase().includes('dry')) {
    hydrationScore = 52 + (varianceSeed % 8) + jitter(3);
  } else if (skinType.toLowerCase().includes('oily')) {
    hydrationScore = 84 + (varianceSeed % 6) + jitter(2);
  } else if (skinType.toLowerCase().includes('combination')) {
    hydrationScore = 68 + (varianceSeed % 7) + jitter(4);
  } else if (skinType.toLowerCase().includes('normal')) {
    hydrationScore = 82 + (varianceSeed % 6) + jitter(5);
  }
  if (climate.toLowerCase().includes('dry') || climate.toLowerCase().includes('cold')) hydrationScore -= 5;
  if (mainConcern.toLowerCase().includes('hydration')) hydrationScore -= 4;

  let poresScore = 76;
  if (skinType.toLowerCase().includes('oily')) {
    poresScore = 56 + (varianceSeed % 8) + jitter(4);
  } else if (skinType.toLowerCase().includes('combination')) {
    poresScore = 66 + (varianceSeed % 7) + jitter(3);
  } else if (skinType.toLowerCase().includes('dry')) {
    poresScore = 88 + (varianceSeed % 6) + jitter(2);
  } else {
    poresScore = 82 + (varianceSeed % 6) + jitter(5);
  }
  if (mainConcern.toLowerCase().includes('pore')) poresScore -= 6;

  let rednessScore = 80;
  if (sensitivity.toLowerCase().includes('reactive') || mainConcern.toLowerCase().includes('redness')) {
    rednessScore = 55 + (varianceSeed % 9) + jitter(3);
  } else if (sensitivity.toLowerCase().includes('mildly')) {
    rednessScore = 70 + (varianceSeed % 8) + jitter(4);
  } else {
    rednessScore = 88 + (varianceSeed % 6) + jitter(2);
  }

  let textureScore = 78;
  if (mainConcern.toLowerCase().includes('texture')) {
    textureScore = 62 + (varianceSeed % 8) + jitter(5);
  } else if (skinType.toLowerCase().includes('dry')) {
    textureScore = 66 + (varianceSeed % 7) + jitter(2);
  } else if (skinType.toLowerCase().includes('oily')) {
    textureScore = 70 + (varianceSeed % 8) + jitter(3);
  } else {
    textureScore = 85 + (varianceSeed % 6) + jitter(4);
  }

  let darkSpotsScore = 82;
  if (mainConcern.toLowerCase().includes('tone') || lifestyle.toLowerCase().includes('sun')) {
    darkSpotsScore = 64 + (varianceSeed % 9) + jitter(4);
  } else {
    darkSpotsScore = 83 + (varianceSeed % 7) + jitter(3);
  }

  let underEyeScore = 78;
  if (lifestyle.toLowerCase().includes('screen') || lifestyle.toLowerCase().includes('travel')) {
    underEyeScore = 64 + (varianceSeed % 8) + jitter(2);
  } else {
    underEyeScore = 80 + (varianceSeed % 7) + jitter(5);
  }

  let skinAppScore = Math.round(
    hydrationScore * 0.25 +
    textureScore * 0.20 +
    rednessScore * 0.20 +
    poresScore * 0.15 +
    darkSpotsScore * 0.10 +
    underEyeScore * 0.10
  );

  // Preset Mode overrides for demo buttons
  if (presetMode === 'dry') {
    hydrationScore = 48;
    textureScore = 62;
    skinAppScore = 64;
    rednessScore = 70;
    poresScore = 86;
  } else if (presetMode === 'oily') {
    hydrationScore = 84;
    poresScore = 56;
    textureScore = 66;
    skinAppScore = 73;
  } else if (presetMode === 'redness') {
    rednessScore = 52;
    skinAppScore = 68;
    textureScore = 70;
    hydrationScore = 65;
  } else if (presetMode === 'glow') {
    skinAppScore = 93;
    hydrationScore = 90;
    textureScore = 89;
    rednessScore = 88;
    darkSpotsScore = 91;
    underEyeScore = 86;
    poresScore = 88;
  }

  const clamp = (val) => Math.min(96, Math.max(45, Math.round(val)));

  // Simple, easy-to-understand Condition Descriptions
  const categories = [
    {
      key: 'skinAppearance',
      title: 'Overall Skin Appearance',
      conditionStatus: skinAppScore < 70 ? 'Condition: Dull / Fatigued Glow ⛅' : (skinAppScore < 82 ? 'Condition: Natural Healthy Glow 🌿' : 'Condition: Radiant & Luminous ✨'),
      score: clamp(skinAppScore),
      observation: skinAppScore > 82 
        ? 'Your skin shows healthy natural brightness with an even, radiant complexion.' 
        : (skinAppScore < 70 ? 'Your skin looks slightly tired or fatigued with muted natural glow.' : 'Your skin has a balanced, natural appearance with subtle everyday glow.'),
      confidence: '92% AI Estimate',
      simpleExplanation: 'This measures how well your skin reflects ambient light, which indicates overall skin vitality and freshness.',
      suggestedApproach: 'Use an antioxidant serum with green tea or gentle Vitamin C in the morning to brighten your natural complexion.'
    },
    {
      key: 'texture',
      title: 'Visible Skin Texture',
      conditionStatus: textureScore < 65 ? 'Condition: Rough / Flaky Texture 🌾' : (textureScore < 78 ? 'Condition: Mildly Uneven Surface 🫧' : 'Condition: Soft & Smooth Surface 🪞'),
      score: clamp(textureScore),
      observation: textureScore < 65 
        ? 'We noticed some visible rough patches or subtle flakiness on the cheeks and forehead.' 
        : (textureScore < 78 ? 'Your skin surface has mild texture variations around the cheek contours.' : 'Your skin looks soft and smooth with very uniform surface feel.'),
      confidence: '88% AI Estimate',
      simpleExplanation: 'Dead skin cells and natural moisture loss can cause the skin surface to feel bumpy or look slightly uneven.',
      suggestedApproach: 'Gently exfoliate 1-2 times a week with mild plant enzymes (like papaya or gentle PHAs) and keep skin moisturized.'
    },
    {
      key: 'hydration',
      title: 'Hydration & Moisture',
      conditionStatus: hydrationScore < 60 ? 'Condition: Dry / Lacks Moisture 💧' : (hydrationScore < 75 ? 'Condition: Mildly Dehydrated 🌤️' : 'Condition: Well Hydrated & Plump ✨'),
      score: clamp(hydrationScore),
      observation: hydrationScore < 60 
        ? 'Your image shows signs of dryness, tightness, and low surface moisture on the cheeks.' 
        : (hydrationScore < 75 ? 'Your skin has moderate moisture but could use an extra hydration boost in dry weather.' : 'Your skin shows great moisture bounce and a supple, dewy appearance.'),
      confidence: '89% AI Estimate',
      simpleExplanation: 'When skin lacks water or natural plant lipids, moisture evaporates quickly, causing dryness and a tight feeling.',
      suggestedApproach: hydrationScore < 60 
        ? 'Pat a hyaluronic acid serum onto damp skin, then seal it in with a plant-ceramide moisturizer.' 
        : 'Continue using a light daily moisturizer and drink plenty of water to maintain moisture bounce.'
    },
    {
      key: 'redness',
      title: 'Visible Redness & Calmness',
      conditionStatus: rednessScore < 65 ? 'Condition: Visible Redness & Sensitive 🌸' : (rednessScore < 78 ? 'Condition: Mild Rosy Tone 🌷' : 'Condition: Calm & Balanced Tone 🕊️'),
      score: clamp(rednessScore),
      observation: rednessScore < 65 
        ? 'We observed noticeable pink or red flushing across your cheeks and around the nose.' 
        : (rednessScore < 78 ? 'There is a mild natural rosy blush across your mid-face.' : 'Your skin tone looks calm, even, and well-balanced without flushing.'),
      confidence: '94% AI Estimate',
      simpleExplanation: 'Sensitive skin or environmental factors like temperature changes and sun can temporarily dilate surface capillaries.',
      suggestedApproach: 'Soothe your skin with Centella Asiatica (Cica), pure Aloe Vera, and fragrance-free botanical barrier balms.'
    },
    {
      key: 'darkSpots',
      title: 'Visible Tone & Dark Spots',
      conditionStatus: darkSpotsScore < 72 ? 'Condition: Visible Sun / Dark Spots ☀️' : 'Condition: Even & Clear Complexion 💎',
      score: clamp(darkSpotsScore),
      observation: darkSpotsScore < 72 
        ? 'We noticed some subtle dark spots or uneven sun-kissed coloration on higher cheekbones.' 
        : 'Your skin tone is very consistent and even, with little to no visible spot contrast.',
      confidence: '86% AI Estimate',
      simpleExplanation: 'Sun exposure and previous blemishes trigger melanin production, leaving behind harmless cosmetic dark marks.',
      suggestedApproach: 'Apply broad-spectrum mineral SPF 50 every morning and use Niacinamide or Licorice Root extract to brighten tone.'
    },
    {
      key: 'underEye',
      title: 'Under-Eye Appearance',
      conditionStatus: underEyeScore < 70 ? 'Condition: Dark Circles / Puffy Eyes 🌙' : 'Condition: Bright & Rested Eyes ☀️',
      score: clamp(underEyeScore),
      observation: underEyeScore < 70 
        ? 'There are mild shadows and slight puffiness visible beneath your lower eyelids.' 
        : 'Your under-eye area looks bright, smooth, and well-rested.',
      confidence: '85% AI Estimate',
      simpleExplanation: 'The skin under your eyes is very delicate. Screen time, fatigue, or fluid retention can cast visible shadows.',
      suggestedApproach: 'Gently dab a cooling caffeine eye gel or green tea compress onto the orbital bone to depuff and awaken.'
    },
    {
      key: 'pores',
      title: 'Visible Pores & Oiliness',
      conditionStatus: poresScore < 65 ? 'Condition: Enlarged Pores / Oily Shine 🍃' : (poresScore < 78 ? 'Condition: Visible T-Zone Pores 🔍' : 'Condition: Refined & Clear Pores 🌟'),
      score: clamp(poresScore),
      observation: poresScore < 65 
        ? 'Pores are visibly noticeable across the nose and inner cheeks with noticeable surface shine.' 
        : (poresScore < 78 ? 'Moderate pore visibility concentrated mainly on the nose and forehead T-zone.' : 'Your pores appear tight, clear, and discreet across all facial zones.'),
      confidence: '91% AI Estimate',
      simpleExplanation: 'When sebaceous glands produce more natural sebum, pores expand slightly to release it, catching ambient light.',
      suggestedApproach: 'Cleanse with a gentle amino-acid gel wash and use 2-5% Niacinamide to balance oil and refine pore appearance.'
    }
  ];

  const overallScore = Math.round(categories.reduce((acc, c) => acc + c.score, 0) / categories.length);

  // Primary summary
  let primaryCharacteristic = 'Balanced skin with healthy vitality and natural glow';
  if (hydrationScore < 60) primaryCharacteristic = 'Visible dryness and low surface moisture needing hydration support';
  else if (poresScore < 65) primaryCharacteristic = 'Visible T-zone shine and prominent pores needing oil balance';
  else if (rednessScore < 65) primaryCharacteristic = 'Noticeable facial redness and sensitive barrier needing soothing care';
  else if (textureScore < 68) primaryCharacteristic = 'Uneven micro-texture needing gentle smoothing and moisture';
  else if (overallScore >= 85) primaryCharacteristic = 'Radiant, luminous complexion with optimal moisture and tone balance';

  let faceShape = 'Oval';
  let hairAppearance = 'Glossy hair framing the forehead line';

  const db = getDatabase();

  let routineKey = 'hydration_barrier';
  let dietId = 'diet_hydration_glow';

  if (hydrationScore < 60 || skinType.toLowerCase().includes('dry')) {
    routineKey = 'hydration_barrier';
    dietId = 'diet_hydration_glow';
  } else if (poresScore < 65 || skinType.toLowerCase().includes('oily')) {
    routineKey = 'sebum_clarifying';
    dietId = 'diet_sebum_clarity_pores';
  } else if (rednessScore < 70 || sensitivity.toLowerCase().includes('reactive')) {
    routineKey = 'redness_calming';
    dietId = 'diet_barrier_calm_redness';
  } else if (textureScore < 75 || overallScore >= 85) {
    routineKey = 'collagen_longevity';
    dietId = 'diet_collagen_longevity';
  }

  const proposedRoutine = db.proposedRoutines?.[routineKey] || db.proposedRoutines?.hydration_barrier || {};
  const matchedDietPlan = (db.dietaryPlans || []).find(d => d.id === dietId) || (db.dietaryPlans || [])[0] || null;

  // Enrich step with real database product details
  const enrichStepWithProduct = (step) => {
    const product = (db.products || []).find(p => p.id === step.productId || p.name === step.name);
    return {
      ...step,
      productId: step.productId || product?.id || null,
      brand: product?.brand || 'Nexus Naturals',
      price: product?.price || '$36',
      keyIngredients: product?.keyIngredients || [],
      howToUse: product?.howToUse || step.instruction,
      skinFit: product?.skinFit || ''
    };
  };

  const morningRoutine = (proposedRoutine.morningRoutine || []).map(enrichStepWithProduct);
  const eveningRoutine = (proposedRoutine.eveningRoutine || []).map(enrichStepWithProduct);
  const weeklyRoutine = (proposedRoutine.weeklyRoutine || []).map(enrichStepWithProduct);

  const proposedProductIds = new Set([
    ...morningRoutine.map(s => s.productId),
    ...eveningRoutine.map(s => s.productId),
    ...weeklyRoutine.map(s => s.productId)
  ].filter(Boolean));

  const proposedProducts = (db.products || []).filter(p => proposedProductIds.has(p.id));

  const ingredientSuggestions = (db.ingredients || []).slice(0, 4).map(ing => ({
    name: ing.name,
    role: ing.category,
    origin: ing.origin,
    why: ing.benefits,
    isNatural: ing.isNatural
  }));

  const recommendations = {
    summary: `Based on your AI Beauty Scan, your cosmetic profile shows ${primaryCharacteristic.toLowerCase()}. Your personalized protocol focuses on natural barrier support, optimal moisture retention, and whole-food botanical nutrition.`,
    routineId: proposedRoutine.id || routineKey,
    routineName: proposedRoutine.name || 'Personalized Bio Beauty Protocol',
    routineFocus: proposedRoutine.focus || primaryCharacteristic,
    morningRoutine,
    eveningRoutine,
    weeklyRoutine,
    proposedProducts,
    dietaryPlan: matchedDietPlan,
    ingredientSuggestions,
    productCategories: [
      { category: 'Gentle Cleanser', focus: 'pH-balanced non-foaming surfactant' },
      { category: 'Humectant Serum', focus: 'Multi-molecular hyaluronic acid + glycerin' },
      { category: 'Ceramide Barrier Cream', focus: 'Physiological lipid ratio (3:1:1)' },
      { category: 'Broad-Spectrum SPF 50+', focus: 'Non-nano zinc oxide with antioxidants' }
    ]
  };

  return {
    success: true,
    analysisId: 'scan_' + Date.now(),
    timestamp: new Date().toISOString(),
    overallScore,
    categories,
    faceShape,
    hairAppearance,
    primaryCharacteristic,
    recommendations,
    disclaimer: 'IMPORTANT NON-MEDICAL NOTICE: Bio Beauty Nexus delivers cosmetic and beauty observations for personal educational and aesthetic routine planning. This analysis does not diagnose diseases, detect clinical dermatological pathologies, or prescribe medical treatments. If you have medical skin concerns or persistent irritation, consult a certified dermatologist.'
  };
}

// AI Hair & Scalp Analysis Simulation based on image, questionnaire & user profile
function analyzeHairImage(imageData, questionnaire = {}, presetMode = null, user = {}) {
  if (presetMode === 'poor_quality' || (!imageData && !presetMode)) {
    return {
      success: false,
      errorType: 'POOR_IMAGE_QUALITY',
      message: 'The uploaded hair photo appears out of focus or lacks sufficient lighting to distinguish strand texture and scalp appearance. Please capture a clear, well-lit photo of your hair and parting.'
    };
  }

  const hairType = (questionnaire.hairType || user.hairType || 'Type 2 Wavy').trim();
  const userIdStr = (user.id || user.email || 'user_hair_guest');
  let userSeed = 0;
  for (let i = 0; i < userIdStr.length; i++) {
    userSeed = (userSeed * 31 + userIdStr.charCodeAt(i)) % 997;
  }

  let densityScore = 80 + (userSeed % 12);
  let textureScore = 76 + ((userSeed * 2) % 12);
  let shineScore = 74 + ((userSeed * 3) % 12);
  let scalpScore = 78 + ((userSeed * 4) % 10);
  let frizzScore = 72 + ((userSeed * 5) % 12);
  let hairTypeLabel = hairType + ' • Medium Porosity';
  let primaryHairObservation = 'Visible natural wave pattern with moderate cuticle frizz and dry mid-lengths';

  if (hairType.includes('Straight') || hairType.includes('Type 1')) {
    textureScore = 85;
    scalpScore = 72;
    frizzScore = 80;
  } else if (hairType.includes('Curly') || hairType.includes('Type 3')) {
    textureScore = 74;
    frizzScore = 64;
    shineScore = 70;
  } else if (hairType.includes('Coily') || hairType.includes('Type 4')) {
    textureScore = 70;
    frizzScore = 60;
    densityScore = 88;
  }

  if (presetMode === 'hair_frizz') {
    frizzScore = 55;
    shineScore = 60;
    densityScore = 80;
    hairTypeLabel = 'Type 2B Wavy • High Porosity Tendency';
    primaryHairObservation = 'Visible surface flyaways and elevated cuticle roughness from humidity or heat';
  } else if (presetMode === 'hair_oily_scalp') {
    scalpScore = 58;
    shineScore = 88;
    frizzScore = 82;
    hairTypeLabel = 'Type 1 Straight • Fine to Medium';
    primaryHairObservation = 'Prominent visual sebum reflection at the root line with smooth lengths';
  } else if (presetMode === 'hair_glossy_curls') {
    densityScore = 92;
    textureScore = 90;
    shineScore = 88;
    scalpScore = 86;
    frizzScore = 85;
    hairTypeLabel = 'Type 3A Curly • Well-Conditioned';
    primaryHairObservation = 'Defined curl clumps with high light-bounce and balanced scalp comfort';
  }

  const clamp = (v) => Math.min(96, Math.max(45, Math.round(v)));

  const categories = [
    {
      key: 'hairDensity',
      title: 'Visible Hair Density',
      conditionStatus: densityScore > 80 ? 'Condition: Full & Abundant Strands 🌿' : 'Condition: Moderate / Needs Density Support 🪴',
      score: clamp(densityScore),
      observation: densityScore > 80 
        ? 'Your hair shows abundant, thick strand coverage along your parting line.' 
        : 'Strand distribution is moderate across the crown, which could benefit from root stimulation.',
      confidence: '91% AI Estimate',
      simpleExplanation: 'Evaluates the visible thickness and coverage of hair strands across your root parting.',
      suggestedApproach: 'Massage a pure Rosemary and Amla botanical scalp nectar into your roots 3 nights a week to awaken hair follicles.'
    },
    {
      key: 'hairTexture',
      title: 'Pattern & Strand Texture',
      conditionStatus: textureScore > 78 ? 'Condition: Well-Defined Wave & Curl 💫' : 'Condition: Uneven Texture / Dry Lengths 🌊',
      score: clamp(textureScore),
      observation: `Observed as ${hairTypeLabel} with natural wave formation.`,
      confidence: '89% AI Estimate',
      simpleExplanation: 'Identifies whether hair strands form straight, wavy, curly, or coily patterns.',
      suggestedApproach: 'Use sulfate-free herbal cleansers and detangle gently with a wide-tooth comb while hair is damp.'
    },
    {
      key: 'hairShine',
      title: 'Hair Shine & Moisture',
      conditionStatus: shineScore > 75 ? 'Condition: Glossy & Hydrated Sheen 🪞' : 'Condition: Dull & Dry Ends 🍂',
      score: clamp(shineScore),
      observation: shineScore > 75 
        ? 'Your hair has a healthy reflective shine across the mid-lengths.' 
        : 'Light reflection is subdued, indicating the outer cuticles need extra hydration.',
      confidence: '87% AI Estimate',
      simpleExplanation: 'When the outer cuticle layer lies flat and smooth, it reflects light like a mirror.',
      suggestedApproach: 'Smooth 2-3 drops of cold-pressed Moroccan Argan Oil or Olive Squalane onto damp ends.'
    },
    {
      key: 'scalpComfort',
      title: 'Visible Scalp Balance',
      conditionStatus: scalpScore < 65 ? 'Condition: Oily Roots or Dry Flakes 🍃' : 'Condition: Clean, Calm & Balanced Scalp 🕊️',
      score: clamp(scalpScore),
      observation: scalpScore < 65 
        ? 'There is a visible tendency towards excess oiliness at the roots or light dry flakiness.' 
        : 'Your scalp parting looks clean, calm, and nicely balanced.',
      confidence: '92% AI Estimate',
      simpleExplanation: 'The scalp produces natural oils that can either build up or become stripped by harsh shampoos.',
      suggestedApproach: 'Use an Aloe Vera and Tea Tree clarifying elixir once a week to soothe and cleanse the scalp.'
    },
    {
      key: 'frizzControl',
      title: 'Frizz & Cuticle Smoothness',
      conditionStatus: frizzScore < 65 ? 'Condition: High Frizz / Raised Cuticles 🌬️' : 'Condition: Sleek & Cohesive Strands ✨',
      score: clamp(frizzScore),
      observation: frizzScore < 65 
        ? 'Noticeable flyaways and raised cuticle micro-fibers along the outer hair silhouette.' 
        : 'Strands lie smoothly together with very minimal flyaway frizz.',
      confidence: '88% AI Estimate',
      simpleExplanation: 'Humidity causes dry, lifted cuticles to swell unevenly, creating flyaways and frizz.',
      suggestedApproach: 'Apply a fermented rice water and botanical bond repair mask weekly, and dry hair with a microfiber towel.'
    }
  ];

  const overallScore = Math.round(categories.reduce((acc, c) => acc + c.score, 0) / categories.length);
  const db = getDatabase();
  const matchedDietPlan = (db.dietaryPlans || []).find(d => d.id === 'diet_hair_density_strength') || (db.dietaryPlans || [])[1] || null;

  const recommendations = {
    summary: `Your Hair Analysis highlights ${primaryHairObservation.toLowerCase()}. Your customized ritual restores strand moisture, calms root congestion, and seals outer cuticles.`,
    dietaryPlan: matchedDietPlan,
    proposedProducts: (db.products || []).filter(p => p.id.startsWith('prod_hair_')),
    washDayRoutine: [
      {
        step: 1,
        title: 'Scalp Clarification & Cleanse',
        product: 'Bio-Botanical Amino Sulfate-Free Shampoo',
        instruction: 'Focus shampoo strictly on the scalp. Massage with fingertips for 2 minutes and let suds glide down lengths.'
      },
      {
        step: 2,
        title: 'Cuticle Repair & Conditioning',
        product: 'Phyto-Keratin Deep Bond Recovery Hair Mask',
        instruction: 'Distribute through mid-lengths and ends. Leave for 5-8 minutes before cool-water rinsing.'
      }
    ],
    dailyCareRoutine: [
      {
        step: 1,
        title: 'Nightly Scalp Fortification',
        product: 'Follicle-Bio Rosemary & Caffeine Scalp Tonic',
        instruction: 'Apply 1-2 droppers onto dry scalp along parting lines; gently press with fingertips.'
      },
      {
        step: 2,
        title: 'Leave-In Cuticle Sealing',
        product: 'Mirror-Gloss Botanical Silk Argan Finishing Drops',
        instruction: 'Warm 2 drops between palms and smooth over ends to repel humidity and lock in shine.'
      }
    ],
    ingredientSuggestions: [
      { name: 'Rosemary Leaf Extract', role: 'Scalp Vitality & Follicle Tonic', why: 'Supports scalp comfort and promotes the appearance of resilient, fuller roots.' },
      { name: 'Hydrolyzed Plant Keratin', role: 'Cuticle Restorer', why: 'Fills microscopic gaps in strand fibers to dramatically reduce frizz and split ends.' },
      { name: 'Cold-Pressed Argan Oil', role: 'Lipid Barrier & Gloss', why: 'Provides essential fatty acids and natural Vitamin E to impart mirror-like sheen without heaviness.' }
    ]
  };

  return {
    success: true,
    analysisId: 'hair_' + Date.now(),
    timestamp: new Date().toISOString(),
    overallScore,
    hairTypeLabel,
    primaryCharacteristic: primaryHairObservation,
    categories,
    recommendations,
    disclaimer: 'IMPORTANT NON-MEDICAL HAIR NOTICE: Bio Beauty Nexus delivers cosmetic hair and scalp observations for personal grooming and routine planning. It does NOT diagnose clinical alopecia, seborrheic dermatitis, or trichological diseases. Consult a trichologist or dermatologist for medical concerns.'
  };
}

// AI Hair Analysis by Questionnaire Calculation
function analyzeHairQuestionnaire(q = {}, user = {}) {
  const pattern = q.hairPattern || 'Type 2 Wavy';
  const thickness = q.strandThickness || 'Medium';
  const density = q.hairDensity || 'Medium';
  const scalp = q.scalpType || 'Balanced / Normal';
  const porosity = q.porosity || 'Medium Porosity';
  const goal = q.primaryGoal || 'Frizz Control & Smooth Cuticles';
  const processing = q.chemicalProcessing || 'Virgin hair';
  const washFreq = q.washFrequency || '2-3 times per week';

  const userIdStr = (user.id || user.email || 'user_quiz');
  let userSeed = 0;
  for (let i = 0; i < userIdStr.length; i++) {
    userSeed = (userSeed * 31 + userIdStr.charCodeAt(i)) % 997;
  }

  // Density score calculation
  let densityScore = density === 'High / Dense' ? (88 + (userSeed % 6)) : (density === 'Medium' ? (76 + (userSeed % 6)) : (60 + (userSeed % 6)));
  
  // Texture score calculation
  let textureScore = 78;
  if (pattern.includes('Type 1')) textureScore = 84 + (userSeed % 5);
  else if (pattern.includes('Type 2')) textureScore = 78 + (userSeed % 5);
  else if (pattern.includes('Type 3')) textureScore = 74 + (userSeed % 5);
  else if (pattern.includes('Type 4')) textureScore = 70 + (userSeed % 5);

  // Shine & Porosity score
  let shineScore = 75;
  if (porosity.includes('High') || processing.includes('Highlight') || processing.includes('heat')) shineScore = 58 + (userSeed % 6);
  else if (porosity.includes('Low')) shineScore = 84 + (userSeed % 5);
  else shineScore = 78 + (userSeed % 5);

  // Scalp Comfort score
  let scalpScore = 82;
  if (scalp.includes('Dry') || scalp.includes('Tight')) scalpScore = 60 + (userSeed % 6);
  else if (scalp.includes('Oily')) scalpScore = 64 + (userSeed % 6);
  else if (scalp.includes('Sensitive') || scalp.includes('Reactive')) scalpScore = 58 + (userSeed % 6);
  else scalpScore = 86 + (userSeed % 6);

  // Frizz Control score
  let frizzScore = 74;
  if (goal.includes('Frizz') || porosity.includes('High') || pattern.includes('Curly') || pattern.includes('Wavy')) frizzScore = 60 + (userSeed % 6);
  if (processing.includes('Virgin') && porosity.includes('Medium')) frizzScore = 84 + (userSeed % 5);

  const clamp = (v) => Math.min(96, Math.max(45, Math.round(v)));

  // Natural Botanical Ingredients from database matched to questionnaire profile
  const naturalIngredients = [];
  if (densityScore < 80 || goal.includes('Density') || goal.includes('Thinning')) {
    naturalIngredients.push({
      name: 'Rosemary Leaf Extract & Essential Oil',
      origin: '100% Pure Botanical',
      role: 'Follicle Stimulator & Root Tonic',
      why: 'Rich in carnosic acid; enhances micro-circulation at the root to improve visible strand density and invigorate sluggish hair follicles.'
    });
    naturalIngredients.push({
      name: 'Organic Amla & Bhringraj',
      origin: 'Ayurvedic Herbal Blend',
      role: 'Ayurvedic Density & Cortex Fortifier',
      why: 'Packed with natural tannins and bio-Vitamin C that fortify hair shafts from within, enhancing rich natural color and hair bounce.'
    });
  }

  if (frizzScore < 75 || porosity.includes('High') || pattern.includes('Curly') || goal.includes('Frizz')) {
    naturalIngredients.push({
      name: 'Cold-Pressed Virgin Argan Oil',
      origin: '100% Pure Moroccan Oil',
      role: 'Lipid Cuticle Sealant & Mirror Gloss',
      why: 'Oleic and linoleic essential fatty acids coat each hair strand in a weightless natural shield that blocks out humidity-induced frizz.'
    });
    naturalIngredients.push({
      name: 'Fermented Rice Water & Hibiscus',
      origin: 'Bio-Fermented Botanical',
      role: 'Tensile Strength & Cuticle Repair',
      why: 'Natural inositol and plant alpha-hydroxy acids penetrate porous strands, smoothing jagged cuticles and defining natural waves/curls.'
    });
  }

  if (scalpScore < 75 || scalp.includes('Oily') || scalp.includes('Dry') || scalp.includes('Flakes')) {
    naturalIngredients.push({
      name: 'Organic Aloe Vera & Tea Tree Hydrosol',
      origin: 'Purifying Plant Complex',
      role: 'Scalp Balancing & Flake Relief',
      why: 'Proteolytic enzymes dissolve dead keratin buildup while steam-distilled tea tree purifies the scalp without disturbing its natural moisture barrier.'
    });
    naturalIngredients.push({
      name: 'Golden Cold-Pressed Jojoba Oil',
      origin: 'Biomimetic Liquid Wax',
      role: 'Sebum Harmonizer & Follicle Unclogger',
      why: 'Biomimetic plant liquid wax that dissolves hardened root sebum and calms tightness or excess oiliness.'
    });
  }

  if (naturalIngredients.length < 3) {
    naturalIngredients.push({
      name: '100% Olive-Derived Plant Squalane',
      origin: 'Mediterranean Botanical Lipid',
      role: 'Featherweight Moisture & Silk Finish',
      why: 'Ultra-lightweight natural lipid that imparts high-gloss shine and silky slip without weighing down fine or medium strands.'
    });
  }

  const categories = [
    {
      key: 'hairDensity',
      title: 'Hair Density & Root Vitality',
      conditionStatus: densityScore > 80 ? 'Condition: Full & Abundant Strands 🌿' : 'Condition: Moderate / Needs Density Support 🪴',
      score: clamp(densityScore),
      observation: densityScore > 80 ? 'Abundant, robust root coverage' : (densityScore > 70 ? 'Moderate follicle distribution' : 'Delicate strand volume with high scalp visibility'),
      confidence: '95% Questionnaire Calibration',
      simpleExplanation: `Calculated from your self-reported ${density.toLowerCase()} hair density and ponytail thickness.`,
      suggestedApproach: 'Warm 2 droppers of pure Rosemary & Amla scalp nectar into root partings 3 nights a week.'
    },
    {
      key: 'hairTexture',
      title: 'Pattern & Strand Texture',
      conditionStatus: textureScore > 78 ? 'Condition: Well-Defined Pattern 💫' : 'Condition: Uneven Texture / Dry Lengths 🌊',
      score: clamp(textureScore),
      observation: `${pattern} with ${thickness.toLowerCase()} fiber diameter`,
      confidence: '96% Questionnaire Calibration',
      simpleExplanation: 'Identifies cuticle shape and how your hair fibers group naturally together.',
      suggestedApproach: 'Use sulfate-free herbal cleansers; detangle exclusively with wide-tooth wooden combs on wet conditioned hair.'
    },
    {
      key: 'hairShine',
      title: 'Moisture Lustre & Cuticle Porosity',
      conditionStatus: shineScore > 75 ? 'Condition: Glossy & Hydrated Sheen 🪞' : 'Condition: Dull & Dry Cuticles 🍂',
      score: clamp(shineScore),
      observation: porosity.includes('High') ? 'Elevated porosity with rapid moisture loss' : 'Balanced moisture retention and healthy specular light reflection',
      confidence: '94% Questionnaire Calibration',
      simpleExplanation: `Your ${porosity.toLowerCase()} dictates how readily cuticles absorb and release water.`,
      suggestedApproach: 'Seal wet ends with 2-3 drops of Cold-Pressed Argan and Olive Squalane.'
    },
    {
      key: 'scalpComfort',
      title: 'Scalp Barrier Comfort',
      conditionStatus: scalpScore < 70 ? 'Condition: Oily Roots or Dry Flakes 🍃' : 'Condition: Clean, Calm & Balanced Scalp 🕊️',
      score: clamp(scalpScore),
      observation: scalpScore < 70 ? `${scalp} with tendency towards irritation or imbalance` : 'Calm, balanced scalp environment',
      confidence: '92% Questionnaire Calibration',
      simpleExplanation: 'Evaluates sebum production, tight sensations, and root breathability.',
      suggestedApproach: 'Apply Organic Aloe Vera gel and gentle Jojoba pre-wash scalp massage.'
    },
    {
      key: 'frizzControl',
      title: 'Frizz Index & Cuticle Smoothness',
      conditionStatus: frizzScore < 70 ? 'Condition: High Frizz / Raised Cuticles 🌬️' : 'Condition: Sleek & Cohesive Strands ✨',
      score: clamp(frizzScore),
      observation: frizzScore < 70 ? 'Disrupted cuticle alignment and elevated halo flyaways' : 'Smooth, cohesive strand alignment',
      confidence: '93% Questionnaire Calibration',
      simpleExplanation: 'Reflects humidity absorption and cuticle smoothness along mid-lengths.',
      suggestedApproach: 'Incorporate weekly Fermented Rice Water & Hibiscus mask treatment.'
    }
  ];

  const overallScore = Math.round(categories.reduce((acc, c) => acc + c.score, 0) / categories.length);
  const db = getDatabase();
  const matchedDietPlan = (db.dietaryPlans || []).find(d => d.id === 'diet_hair_density_strength') || (db.dietaryPlans || [])[1] || null;

  return {
    success: true,
    analysisId: 'hair_q_' + Date.now(),
    analysisType: 'questionnaire',
    timestamp: new Date().toISOString(),
    overallScore,
    hairTypeLabel: `${pattern} • ${porosity}`,
    primaryCharacteristic: `Custom questionnaire profile: ${pattern} with ${porosity.toLowerCase()} and ${scalp.toLowerCase()} scalp`,
    categories,
    recommendations: {
      summary: `Based on your Hair Questionnaire, your natural profile indicates ${pattern.toLowerCase()} with ${porosity.toLowerCase()}. We have formulated a 100% natural, botanical ritual focused on root vitality, natural cuticle sealing, and scalp microbiome balance.`,
      proposedProducts: (db.products || []).filter(p => p.id.startsWith('prod_hair_')),
      dietaryPlan: matchedDietPlan,
      washDayRoutine: [
        {
          step: 1,
          title: 'Pre-Wash Herbal Scalp Oil Massage',
          productId: 'prod_hair_01',
          product: 'Ayurvedic Amla, Rosemary & Bhringraj Scalp Nectar',
          brand: 'Nexus Naturals',
          price: '$38',
          instruction: 'Warm 1-2 droppers between fingertips. Massage into scalp partings for 3-5 minutes before washing to stimulate micro-circulation.'
        },
        {
          step: 2,
          title: 'Gentle Botanical Cleanse',
          productId: 'prod_hair_04',
          product: 'Tea Tree & Aloe Vera Scalp Clarifying Elixir',
          brand: 'Nexus Naturals',
          price: '$28',
          instruction: 'Apply directly to wet roots to dissolve sebum buildup and soothe the scalp without stripping natural lipids.'
        },
        {
          step: 3,
          title: 'Deep Plant Mask & Cuticle Bond Seal',
          productId: 'prod_hair_02',
          product: 'Fermented Rice Water & Hibiscus Curl Recovery Mask',
          brand: 'Nexus Naturals',
          price: '$36',
          instruction: 'Rake generously through damp mid-lengths to ends. Detangle gently and rinse with cool water after 10 minutes.'
        }
      ],
      dailyCareRoutine: [
        {
          step: 1,
          title: 'Nightly Scalp Tonic Drops',
          productId: 'prod_hair_01',
          product: 'Ayurvedic Amla, Rosemary & Bhringraj Scalp Nectar',
          brand: 'Nexus Naturals',
          price: '$38',
          instruction: 'Mist or drop onto clean scalp along partings before bed; lightly press with pads of your fingers.'
        },
        {
          step: 2,
          title: 'Daily Cuticle Sealant & Shine Drops',
          productId: 'prod_hair_03',
          product: 'Cold-Pressed Argan & Olive Squalane Silk Drops',
          brand: 'Nexus Naturals',
          price: '$32',
          instruction: 'Smooth 2 drops over damp or dry ends to eliminate frizz and shield against atmospheric humidity.'
        }
      ],
      ingredientSuggestions: naturalIngredients
    },
    disclaimer: 'IMPORTANT NON-MEDICAL HAIR ADVISORY: This questionnaire provides cosmetic observations and natural grooming guidance based on your self-reported hair and scalp characteristics. It is NOT a clinical diagnosis for alopecia, telogen effluvium, psoriasis, or trichological disorders. Consult a licensed dermatologist or trichologist for medical conditions.'
  };
}

// AI Beauty Assistant response generator
function generateAssistantReply(question, contextAnalysis = null) {
  const q = (question || '').toLowerCase();
  
  if (q.includes('hair') || q.includes('scalp') || q.includes('frizz') || q.includes('curls')) {
    return `### Bio Hair & Scalp Assistant 💇‍♀️\n\n- **Hair Texture & Frizz**: Frizz happens when the outer cuticle is dry or raised, absorbing atmospheric moisture unevenly. Look for **Hydrolyzed Plant Keratin** and **Argan Oil** to smooth the cuticle.\n- **Scalp Care**: A healthy scalp produces vibrant-looking hair. Massage a **Rosemary & Caffeine Scalp Tonic** into root partings 3-4 times a week.\n- **Wash Day Tip**: Shampoo your roots only, and condition mid-lengths to ends with lukewarm-to-cool water to seal in shine.\n\n*All hair guidance is strictly cosmetic and non-medical!*`;
  }

  if (q.includes('what does my analysis mean') || q.includes('analysis mean') || q.includes('explain analysis')) {
    if (contextAnalysis) {
      return `### Understanding Your Bio Beauty Profile\n\nYour recent scan achieved an overall cosmetic balance score of **${contextAnalysis.overallScore}/100**.\n\n- **Skin Appearance**: Reflects healthy surface light-bounce and vitality.\n- **Hydration Appearance**: Measures how plump and supple the outer layer looks.\n- **Visible Redness**: Tracks superficial rosy flushing across sensitive areas.\n- **Visible Pores**: Evaluates how visible follicular pores appear in your T-zone.\n\n*Reminder: These are AI cosmetic estimates designed to help structure your beauty routine, not medical measurements!*`;
    }
    return `### Understanding Bio Beauty Analysis\n\nYour Bio Beauty profile evaluates **7 visible cosmetic dimensions**: skin luminosity, micro-texture, hydration appearance, surface redness, dark spot contrast, under-eye contours, and pore visibility. Each insight guides your non-medical cosmetic routine steps!`;
  }

  if (q.includes('morning routine') || q.includes('build me a morning routine') || q.includes('morning')) {
    return `### Your Personalized Morning Routine ☀️\n\n1. **Step 1 - Cleanse Gently**: Non-foaming botanical wash.\n2. **Step 2 - Hydrating Essence**: Multi-weight Hyaluronic Acid patted onto damp skin.\n3. **Step 3 - Antioxidant Serum**: 5% Niacinamide or gentle Vitamin C derivative.\n4. **Step 4 - Mineral Broad-Spectrum SPF 50+**: Daily broad-spectrum UV defense!\n\n*Apply your SPF 15 minutes before stepping outdoors.*`;
  }

  if (q.includes('ingredient') || q.includes('which ingredients')) {
    return `### Key Beauty Ingredients for Your Profile 🧪\n\n- **Multi-Molecular Hyaluronic Acid**: Deep surface hydration.\n- **Ceramides (NP, AP, EOP)**: Essential barrier repair lipids.\n- **Centella Asiatica (Cica)**: Renowned botanical calming agent for visible redness.\n- **Niacinamide (2-5%)**: Refines pore appearance and harmonizes tone.\n- **Plant-Derived Squalane**: Weightless lipid moisture lock.\n- **Rosemary Extract & Keratin**: Star actives for hair cuticle smoothing and scalp vitality!`;
  }

  if (q.includes('texture') || q.includes('skin texture result')) {
    return `### Decoding Skin Texture 🔍\n\nVisible skin texture reflects the surface smoothness and micro-relief of your skin. To refine texture safely:\n- Do not over-scrub with harsh physical scrubs.\n- Use gentle PHAs or enzyme exfoliants 1-2 times weekly.\n- Apply barrier-reinforcing ceramides and peptides.`;
  }

  if (q.includes('diet') || q.includes('food') || q.includes('nutrition') || q.includes('eat') || q.includes('superfood') || q.includes('recipe') || q.includes('meal')) {
    return `### Personalized Beauty & Hair Dietary Protocol 🥗\n\nNutritional support fuels cellular skin renewal and follicular strength from the inside out:\n\n- **Skin Barrier Hydration**: Consume Omega-3 rich foods (wild salmon, chia seeds, walnuts) and healthy monounsaturated fats (avocados, extra virgin olive oil) to lock in epidermal lipids.\n- **Hair Follicle Biomass**: Ensure adequate zinc (pumpkin seeds, lentils) and silica/antioxidants (amla, rosemary teas) to support active anagen hair growth.\n- **Collagen & Elasticity Defense**: Fuel lysyl oxidase enzymes with natural bioavailable Vitamin C (camu camu, berries, bell peppers) and Tremella snow mushroom polysaccharides.\n- **Sebum & Redness Harmony**: Sip organic spearmint tea and matcha green tea to curb oxidative sebum stress.\n\n*Check the **Dietary Plan** tab in your top navigation for your full meal schedule!*`;
  }

  if (q.includes('product') || q.includes('database') || q.includes('nexus naturals') || q.includes('proposed')) {
    return `### Proposed Nexus Naturals Database Formulations 🌿\n\nYour routine directly matches our clean botanical database formulas:\n\n- **Cleansers**: *Clarifying Botanical Amino Gel Cleanser* (White willow bark + green tea)\n- **Essences**: *Cellular Hydration Micro-Essence* (Tremella mushroom + fermented rice water)\n- **Serums**: *Pore Refine & Radiance Phyto-Serum* (5% Niacinamide + Cica)\n- **Barrier Creams**: *Bio-Regenerative Ceramide Recovery Balm* (Ceramides + Olive Squalane)\n- **Hair & Scalp**: *Ayurvedic Amla, Rosemary & Bhringraj Scalp Nectar* and *Fermented Rice Water Mask*\n\n*All formulas are 100% plant-based, non-comedogenic, and silicone-free!*`;
  }

  return `### Beauty Assistant Insight\n\nThank you for asking! Bio Beauty Nexus provides non-medical cosmetic guidance for skin and hair care.\n\nYou can ask me:\n- **"Build me a morning routine"**\n- **"What dietary plan should I follow?"**\n- **"What does my analysis mean?"**\n- **"Which ingredients should I look for?"**\n- **"How do I improve frizzy hair and scalp health?"**`;
}

// Create HTTP server
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Auth-Token');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  // Helper to parse JSON body safely across multi-byte UTF-8 chunks
  const parseJsonBody = (callback) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const MAX_BODY_BYTES = 15 * 1024 * 1024; // 15 MB for base64 selfie uploads

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        callback(new Error('Request payload too large'), null);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        const payload = body.trim() ? JSON.parse(body) : {};
        callback(null, payload);
      } catch (err) {
        callback(err, null);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      callback(err, null);
    });
  };

  // Health & DB readiness check (no PII exposed)
  if (pathname === '/api/health' && req.method === 'GET') {
    const db = getDatabase();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      environment: process.env.RENDER ? 'render' : (process.env.NODE_ENV || 'local'),
      storage: {
        primaryDbPath: USE_CUSTOM_DB_PATH ? path.basename(PRIMARY_DB_PATH) : 'data/database.json',
        persistentConfigured: USE_CUSTOM_DB_PATH,
        dbFileExists: fs.existsSync(PRIMARY_DB_PATH)
      },
      counts: {
        users: db.users.length,
        products: db.products.length,
        ingredients: db.ingredients.length,
        dietaryPlans: db.dietaryPlans.length
      }
    }));
    return;
  }

  // ----------------------------------------------------
  // AUTH ENDPOINTS: Register, Login, Me, Logout
  // ----------------------------------------------------
  if (pathname === '/api/auth/register' && req.method === 'POST') {
    parseJsonBody((err, payload) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
      }

      const name = typeof payload.name === 'string' ? payload.name.trim() : '';
      const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
      const password = typeof payload.password === 'string' ? payload.password : '';
      const { skinType, hairType } = payload;

      if (!name || !email || !password) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Name, email, and password are required' }));
      }

      const db = getDatabase();
      const existingUser = db.users.find(u => (u.email || '').trim().toLowerCase() === email);
      if (existingUser) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'An account with this email already exists' }));
      }

      const newUser = {
        id: 'usr_' + Date.now(),
        name,
        email,
        passwordHash: hashPassword(password),
        skinType: skinType || 'Combination',
        hairType: hairType || 'Wavy',
        createdAt: new Date().toISOString()
      };

      db.users.push(newUser);
      if (!saveDatabase(db)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Unable to persist user registration' }));
      }

      const token = generateUserToken(newUser.id);
      SESSIONS.set(token, newUser.id);

      const userSafe = { ...newUser };
      delete userSafe.passwordHash;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, token, user: userSafe }));
    });
    return;
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    parseJsonBody((err, payload) => {
      if (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Invalid JSON' }));
      }

      const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
      const password = typeof payload.password === 'string' ? payload.password : '';

      if (!email || !password) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Email and password are required' }));
      }

      const db = getDatabase();
      const user = db.users.find(u => (u.email || '').trim().toLowerCase() === email);

      if (!user || !verifyPassword(password, user.passwordHash)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Invalid email or password' }));
      }

      const token = generateUserToken(user.id);
      SESSIONS.set(token, user.id);

      const userSafe = { ...user };
      delete userSafe.passwordHash;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, token, user: userSafe }));
    });
    return;
  }

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const user = getAuthenticatedUser(req);
    
    if (user) {
      const userSafe = { ...user };
      delete userSafe.passwordHash;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, user: userSafe }));
    }

    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'Not authenticated', errorType: 'AUTH_REQUIRED' }));
    return;
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const authHeader = req.headers.authorization || req.headers['x-auth-token'] || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token) {
      REVOKED_TOKENS.add(token);
      SESSIONS.delete(token);
    }

    parseJsonBody((err, payload) => {
      if (payload && payload.token) {
        const payloadToken = String(payload.token).replace(/^Bearer\s+/i, '').trim();
        if (payloadToken) {
          REVOKED_TOKENS.add(payloadToken);
          SESSIONS.delete(payloadToken);
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: 'Logged out successfully' }));
    });
    return;
  }

  // ----------------------------------------------------
  // SKIN & HAIR ANALYSIS API ENDPOINTS (AUTH REQUIRED)
  // ----------------------------------------------------
  if (pathname === '/api/analyze-beauty-image' && req.method === 'POST') {
    parseJsonBody((err, payload) => {
      try {
        const authUser = getAuthenticatedUser(req, payload);
        if (!authUser) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            errorType: 'AUTH_REQUIRED',
            message: 'Authentication required. Please sign in or register before starting your AI Beauty Scan.'
          }));
        }

        const img = payload.image || payload.imageData;
        const result = analyzeBeautyImage(img, payload.questionnaire, payload.presetMode, authUser);
        if (result.success) {
          result.userId = authUser.id;
          result.userName = authUser.name;

          const db = getDatabase();
          const historyEntry = {
            id: result.analysisId,
            userId: authUser.id,
            userName: authUser.name,
            date: result.timestamp,
            monthLabel: new Date(result.timestamp).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
            overallScore: result.overallScore,
            summary: result.primaryCharacteristic,
            metrics: {
              skinAppearance: result.categories.find(c => c.key === 'skinAppearance'),
              texture: result.categories.find(c => c.key === 'texture'),
              hydration: result.categories.find(c => c.key === 'hydration'),
              redness: result.categories.find(c => c.key === 'redness'),
              darkSpots: result.categories.find(c => c.key === 'darkSpots'),
              underEye: result.categories.find(c => c.key === 'underEye'),
              pores: result.categories.find(c => c.key === 'pores')
            },
            faceShape: result.faceShape,
            hairAppearance: result.hairAppearance,
            keyRecommendations: result.recommendations.summary
          };
          db.analysisHistory.push(historyEntry);
          saveDatabase(db);
        }

        res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        console.error('API Error:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Error processing beauty image' }));
      }
    });
    return;
  }

  if (pathname === '/api/analyze-hair' && req.method === 'POST') {
    parseJsonBody((err, payload) => {
      try {
        const authUser = getAuthenticatedUser(req, payload);
        if (!authUser) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            errorType: 'AUTH_REQUIRED',
            message: 'Authentication required. Please sign in or register before starting your Hair Analysis.'
          }));
        }

        const img = payload.image || payload.imageData;
        const result = analyzeHairImage(img, payload.questionnaire, payload.presetMode, authUser);
        if (result.success) {
          result.userId = authUser.id;
          result.userName = authUser.name;
          const db = getDatabase();
          db.hairAnalysisHistory.push(result);
          saveDatabase(db);
        }
        res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Error analyzing hair image' }));
      }
    });
    return;
  }

  if (pathname === '/api/analyze-hair-questionnaire' && req.method === 'POST') {
    parseJsonBody((err, payload) => {
      try {
        const authUser = getAuthenticatedUser(req, payload);
        if (!authUser) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            errorType: 'AUTH_REQUIRED',
            message: 'Authentication required. Please sign in or register before taking the Hair Questionnaire.'
          }));
        }

        const result = analyzeHairQuestionnaire(payload.questionnaire || payload, authUser);
        if (result.success) {
          result.userId = authUser.id;
          result.userName = authUser.name;
          const db = getDatabase();
          db.hairAnalysisHistory.push(result);
          saveDatabase(db);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        console.error('Error analyzing hair questionnaire:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Error analyzing hair questionnaire' }));
      }
    });
    return;
  }

  if (pathname === '/api/history' && req.method === 'GET') {
    const db = getDatabase();
    const authUser = getAuthenticatedUser(req);
    let history = db.analysisHistory;
    let hairHistory = db.hairAnalysisHistory;
    if (authUser) {
      const userHistory = history.filter(h => h.userId === authUser.id);
      if (userHistory.length > 0) history = userHistory;
      const userHairHistory = hairHistory.filter(h => h.userId === authUser.id);
      if (userHairHistory.length > 0) hairHistory = userHairHistory;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, history, hairHistory }));
    return;
  }

  if (pathname === '/api/assistant' && req.method === 'POST') {
    parseJsonBody((err, payload) => {
      const reply = generateAssistantReply(payload.question, payload.contextAnalysis);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, reply }));
    });
    return;
  }

  if (pathname === '/api/products' && req.method === 'GET') {
    const db = getDatabase();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, products: db.products, ingredients: db.ingredients }));
    return;
  }

  if (pathname === '/api/dietary-plans' && req.method === 'GET') {
    const db = getDatabase();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, dietaryPlans: db.dietaryPlans }));
    return;
  }

  if (pathname === '/api/proposed-routines' && req.method === 'GET') {
    const db = getDatabase();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, proposedRoutines: db.proposedRoutines }));
    return;
  }

  // Static file serving from bbn-frontend/ (or public/) directory
  const staticRoot = fs.existsSync(path.join(__dirname, 'bbn-frontend'))
    ? path.join(__dirname, 'bbn-frontend')
    : path.join(__dirname, 'public');

  let filePath = path.join(staticRoot, pathname === '/' ? 'index.html' : pathname);
  
  if (!filePath.startsWith(staticRoot)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Access Denied');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      const indexPath = path.join(staticRoot, 'index.html');
      fs.readFile(indexPath, (readErr, content) => {
        if (readErr) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('404 Not Found');
        } else {
          res.writeHead(200, { 
            'Content-Type': 'text/html; charset=UTF-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          });
          res.end(content);
        }
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Server Error Reading File');
      } else {
        res.writeHead(200, { 
          'Content-Type': contentType,
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(content);
      }
    });
  });
});

server.listen(PORT, () => {
  console.log(`🌿 Bio Beauty Nexus Server running on http://localhost:${PORT}`);
});
