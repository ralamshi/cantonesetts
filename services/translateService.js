// Google Translate 翻譯服務
class TranslateService {
  constructor() {
    // 網站語言代碼 → Google Translate 代碼
    this.languageMap = {
      yue: 'yue',
      zh: 'zh-CN',
      en: 'en',
      ja: 'ja',
      ko: 'ko',
      de: 'de'
    };

    try {
      if (process.env.GOOGLE_SERVICE_ACCOUNT_KEY) {
        const { Translate } = require('@google-cloud/translate').v2;
        const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY);
        this.translate = new Translate({ credentials, projectId: credentials.project_id });
        this.isConfigured = true;
        console.log('✅ Google 翻譯服務配置正常');
      } else {
        this.isConfigured = false;
        console.log('⚠️  Google 翻譯服務未配置：缺少 GOOGLE_SERVICE_ACCOUNT_KEY');
      }
    } catch (error) {
      this.isConfigured = false;
      console.warn('⚠️  Google 翻譯服務初始化失敗:', error.message);
    }
  }

  isSupported(lang) {
    return Object.prototype.hasOwnProperty.call(this.languageMap, lang);
  }

  async translateText(text, from, to) {
    if (!this.isConfigured) {
      throw new Error('翻譯服務未配置');
    }

    const [translation] = await this.translate.translate(text, {
      from: this.languageMap[from],
      to: this.languageMap[to],
      format: 'text'
    });
    return translation;
  }
}

module.exports = { TranslateService };
