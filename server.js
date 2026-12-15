const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const path = require('path');
const { toSsmlBody, needsSsml } = require('./utils/ssml');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;
const MAX_TEXT_LENGTH = 5000;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// 初始化服務
let googleTTS = null;
let microsoftTTS = null;
let translateService = null;

// Google TTS 初始化
try {
  const textToSpeech = require('@google-cloud/text-to-speech');
  if (process.env.GOOGLE_SERVICE_ACCOUNT_KEY) {
    const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY);
    googleTTS = new textToSpeech.TextToSpeechClient({
      credentials: credentials
    });
    console.log('✅ Google TTS 配置成功');
  } else {
    console.log('⚠️  Google TTS 未配置');
  }
} catch (error) {
  console.log('⚠️  Google TTS 初始化失敗:', error.message);
}

// Microsoft TTS 初始化
try {
  const { MicrosoftTTSClient } = require('./services/providers/microsoftTTS');
  microsoftTTS = new MicrosoftTTSClient();
} catch (error) {
  console.log('⚠️  Microsoft TTS 初始化失敗:', error.message);
}

// 翻譯服務初始化
try {
  const { TranslateService } = require('./services/translateService');
  translateService = new TranslateService();
} catch (error) {
  console.log('⚠️  翻譯服務初始化失敗:', error.message);
}

// 中間件
// Railway 喺 proxy 後面，要信任第一層先攞到真實 IP 做 rate limit
app.set('trust proxy', 1);
// CSP 關閉：前端用 inline script 同外部字型／圖示
app.use(helmet({ contentSecurityPolicy: false }));
// 只容許 ALLOWED_ORIGINS 跨域 call API；同源嘅網頁本身唔受影響
app.use(cors({ origin: ALLOWED_ORIGINS }));
app.use(express.json({ limit: '50kb' }));

// 經 Cloudflare proxy 時，req.ip 會係 Cloudflare 嘅 IP；真正用家 IP 喺 CF-Connecting-IP
function getClientIp(req) {
  return req.get('cf-connecting-ip') || req.ip;
}

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(getClientIp(req)),
  message: { success: false, message: '請求太頻密，請一分鐘後再試' }
});
app.use('/api/', apiLimiter);

// 限制文字長度，避免超大請求消耗 API 費用
function rejectLongText(req, res, next) {
  const { text } = req.body || {};
  if (typeof text === 'string' && text.length > MAX_TEXT_LENGTH) {
    return res.status(413).json({
      success: false,
      message: `文字太長，上限 ${MAX_TEXT_LENGTH} 字`
    });
  }
  next();
}
app.use(['/api/v1/synthesize', '/api/v1/translate'], rejectLongText);

// 全站每日字數上限：就算有人用好多個 IP，每日費用都有封頂
// 計數放喺記憶體，server 重啟會歸零（單一 instance 足夠）
const DAILY_CHAR_LIMITS = {
  synthesize: Number(process.env.DAILY_SYNTH_CHAR_LIMIT) || 200000,
  translate: Number(process.env.DAILY_TRANSLATE_CHAR_LIMIT) || 100000
};
const dailyUsage = { date: '', synthesize: 0, translate: 0 };

function todayInHongKong() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Hong_Kong' });
}

function enforceDailyLimit(kind) {
  return (req, res, next) => {
    const { text } = req.body || {};
    if (typeof text !== 'string') return next();

    const today = todayInHongKong();
    if (dailyUsage.date !== today) {
      dailyUsage.date = today;
      dailyUsage.synthesize = 0;
      dailyUsage.translate = 0;
    }

    if (dailyUsage[kind] + text.length > DAILY_CHAR_LIMITS[kind]) {
      console.warn(`⚠️  ${kind} 今日用量已滿：${dailyUsage[kind]}/${DAILY_CHAR_LIMITS[kind]}`);
      return res.status(429).json({
        success: false,
        message: '今日用量已滿，請聽日再試'
      });
    }

    dailyUsage[kind] += text.length;
    next();
  };
}
app.use('/api/v1/synthesize', enforceDailyLimit('synthesize'));
app.use('/api/v1/translate', enforceDailyLimit('translate'));
app.use(express.static(path.join(__dirname, 'public')));

// 日誌中間件
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
  next();
});

// 健康檢查
app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    services: {
      googleTTS: googleTTS ? 'Ready' : 'Not configured',
      microsoftTTS: microsoftTTS?.isConfigured ? 'Ready' : 'Not configured',
      translateService: translateService?.isConfigured ? 'Ready' : 'Not configured'
    }
  });
});

// Favicon
app.get('/favicon.ico', (req, res) => {
  res.status(204).end();
});

// Google TTS 合成函數
async function synthesizeWithGoogle(text, voice, language, rate, pitch, volume) {
  if (!googleTTS) {
    throw new Error('Google TTS 未配置');
  }

  const languageMap = {
    'yue': 'yue-HK',
    'zh': 'zh-CN',
    'en': 'en-US',
    'ja': 'ja-JP',
    'ko': 'ko-KR',
    'de': 'de-DE'
  };

  const languageCode = languageMap[language];
  const useSsml = needsSsml(text);

  // pitch 單位係半音，Google 接受 -20 至 +20，前端滑桿係 -10 至 +10，直接用
  const request = {
    input: useSsml ? { ssml: buildSSML(text, rate, pitch) } : { text: text },
    voice: {
      languageCode,
      name: voice
    },
    audioConfig: {
      audioEncoding: 'MP3',
      speakingRate: useSsml ? 1.0 : (rate || 1.0),
      pitch: useSsml ? 0 : (pitch || 0),
      volumeGainDb: volumeToDb(volume || 1.0)
    }
  };

  const [response] = await googleTTS.synthesizeSpeech(request);
  return response.audioContent.toString('base64');
}

// 構建 SSML
function buildSSML(text, rate, pitch) {
  const ratePercent = Math.round((rate - 1) * 100);
  const pitchSemitones = pitch || 0;

  return `<speak>
    <prosody rate="${ratePercent >= 0 ? '+' : ''}${ratePercent}%" pitch="${pitchSemitones >= 0 ? '+' : ''}${pitchSemitones}st">
      ${toSsmlBody(text)}
    </prosody>
  </speak>`;
}

// 音量轉換
function volumeToDb(volume) {
  return Math.round(20 * Math.log10(Math.max(0.1, volume)));
}

// 語音合成 API
app.post('/api/v1/synthesize', async (req, res) => {
  try {
    const {
      text,
      engine = 'google',
      voice = 'yue-HK-Standard-A',
      language = 'yue',
      rate = 1.0,
      pitch = 0.0,
      volume = 1.0
    } = req.body;

    if (!text || text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: '請輸入要朗讀的文字'
      });
    }

    console.log(`🎤 TTS 請求: ${engine} | ${language} | ${voice} | "${text.substring(0, 50)}..."`);

    let audioContent;

    if (engine === 'microsoft') {
      if (!microsoftTTS?.isConfigured) {
        return res.status(503).json({
          success: false,
          message: 'Microsoft Azure TTS 服務未配置，請檢查 AZURE_SPEECH_KEY'
        });
      }
      
      audioContent = await microsoftTTS.synthesize({
        text: text.trim(),
        voice,
        language,
        rate: parseFloat(rate),
        pitch: parseFloat(pitch),
        volume: parseFloat(volume)
      });
    } else if (engine === 'google') {
      if (!googleTTS) {
        return res.status(503).json({
          success: false,
          message: 'Google TTS 服務未配置，請檢查環境變數'
        });
      }
      
      audioContent = await synthesizeWithGoogle(
        text.trim(),
        voice,
        language,
        parseFloat(rate),
        parseFloat(pitch),
        parseFloat(volume)
      );
    } else {
      return res.status(501).json({
        success: false,
        message: `${engine} 引擎開發中`
      });
    }

    res.json({
      success: true,
      audioContent,
      metadata: {
        engine,
        voice,
        language,
        textLength: text.length,
        timestamp: new Date().toISOString()
      }
    });

  } catch (error) {
    console.error('❌ TTS 錯誤:', error);
    
    const rawMessage = error.message || '';
    let errorMessage = '語音合成失敗，請稍後再試';
    if (rawMessage.includes('INVALID_ARGUMENT')) {
      errorMessage = '語音參數無效，請檢查語音選擇';
    } else if (rawMessage.includes('UNAUTHENTICATED')) {
      errorMessage = 'API 認證失敗，請檢查配置';
    }
    
    res.status(500).json({
      success: false,
      message: errorMessage
    });
  }
});

// 翻譯 API
app.post('/api/v1/translate', async (req, res) => {
  try {
    const { text, from, to } = req.body;

    if (!text || text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: '請輸入要翻譯的文字'
      });
    }

    if (from === to) {
      return res.json({
        success: true,
        translatedText: text.trim(),
        originalText: text.trim(),
        from,
        to,
        isSameLanguage: true
      });
    }

    console.log(`🌐 翻譯請求: ${from} -> ${to} | "${text.substring(0, 50)}..."`);

    if (!translateService?.isConfigured) {
      return res.status(503).json({
        success: false,
        message: '翻譯服務未配置'
      });
    }

    if (!translateService.isSupported(from) || !translateService.isSupported(to)) {
      return res.status(400).json({
        success: false,
        message: '不支援呢個語言'
      });
    }

    const translatedText = await translateService.translateText(text.trim(), from, to);

    res.json({
      success: true,
      translatedText,
      originalText: text.trim(),
      from,
      to,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('❌ 翻譯錯誤:', error);
    res.status(500).json({
      success: false,
      message: '翻譯失敗'
    });
  }
});

// 語音列表 API
app.get('/api/v1/voices', async (req, res) => {
  const { engine = 'google', language = 'yue' } = req.query;
  
  try {
    let voices = [];

    if (engine === 'microsoft') {
      if (microsoftTTS?.isConfigured) {
        voices = await microsoftTTS.getVoices(language);
      }
    } else if (engine === 'google') {
      const googleVoices = {
        yue: [
          { id: 'yue-HK-Standard-A', name: '曉美', gender: 'female' },
          { id: 'yue-HK-Standard-B', name: '家明', gender: 'male' },
          { id: 'yue-HK-Standard-C', name: '小晴', gender: 'female' },
          { id: 'yue-HK-Standard-D', name: '阿仔', gender: 'male' }
        ],
        en: [
          { id: 'en-US-Standard-C', name: 'Emma', gender: 'female' },
          { id: 'en-US-Standard-A', name: 'James', gender: 'male' },
          { id: 'en-US-Standard-E', name: 'Sophie', gender: 'female' },
          { id: 'en-US-Standard-D', name: 'David', gender: 'male' }
        ],
        ja: [
          { id: 'ja-JP-Standard-A', name: '麻衣', gender: 'female' },
          { id: 'ja-JP-Standard-C', name: '太郎', gender: 'male' }
        ],
        ko: [
          { id: 'ko-KR-Standard-A', name: '지은', gender: 'female' },
          { id: 'ko-KR-Standard-C', name: '민수', gender: 'male' }
        ],
        de: [
          { id: 'de-DE-Standard-A', name: 'Anna', gender: 'female' },
          { id: 'de-DE-Standard-B', name: 'Hans', gender: 'male' }
        ]
      };
      voices = googleVoices[language] || [];
    }
    
    res.json({
      success: true,
      voices,
      engine,
      language
    });
  } catch (error) {
    console.error('❌ 語音列表錯誤:', error);
    res.status(500).json({
      success: false,
      message: '無法取得語音列表'
    });
  }
});

// 主頁
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// 錯誤處理
app.use((err, req, res, next) => {
  console.error('錯誤:', err);
  res.status(500).json({
    success: false,
    message: '服務器錯誤'
  });
});

// 啟動服務器
app.listen(PORT, () => {
  console.log('\n🎉 === 見字就讀多語言TTS系統啟動成功 ===');
  console.log(`🚀 運行在: http://localhost:${PORT}`);
  console.log(`📝 環境: ${process.env.NODE_ENV || 'development'}`);
  console.log('\n📋 服務狀態:');
  console.log(`  🔧 Google TTS: ${googleTTS ? '✅ 準備就緒' : '❌ 未配置'}`);
  console.log(`  🔧 Microsoft TTS: ${microsoftTTS?.isConfigured ? '✅ 準備就緒' : '❌ 未配置'}`);
  console.log(`  🔧 翻譯服務: ${translateService?.isConfigured ? '✅ Google API' : '❌ 未配置'}`);
  console.log('\n🔗 可用端點:');
  console.log(`  📊 健康檢查: http://localhost:${PORT}/health`);
  console.log(`  🎤 語音合成: POST http://localhost:${PORT}/api/v1/synthesize`);
  console.log(`  🌐 翻譯服務: POST http://localhost:${PORT}/api/v1/translate`);
  console.log(`  📋 語音列表: GET http://localhost:${PORT}/api/v1/voices`);
  console.log('==========================================\n');
});

module.exports = app;