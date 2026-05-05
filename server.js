require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const puppeteer = require('puppeteer');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const Airtable = require('airtable');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));

async function scrapeWebsite(url) {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });

    const data = await page.evaluate(() => {
      const title = document.title || '';
      const description = document.querySelector('meta[name="description"]')?.content || '';
      const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 3000);
      const pricingMatches = document.body?.innerText.match(/\$[\d,]+|precio|plan|tarifa|mensual|anual/gi) || [];
      const pricingSignals = [...new Set(pricingMatches)].slice(0, 10).join(', ');
      return { title, description, bodyText, pricingSignals };
    });

    return data;
  } catch (err) {
    console.error('Scraping error:', err.message);
    return null;
  } finally {
    if (browser) await browser.close();
  }
}

function buildGeminiPrompt(data, scraped) {
  const { nombre, empresa, email, presupuesto, info, url } = data;

  const scrapedSection = scraped
    ? `=== ANÁLISIS DE SU PÁGINA WEB ===
Título de la web: ${scraped.title || 'No disponible'}
Meta descripción: ${scraped.description || 'No disponible'}
Contenido principal (primeros 3000 caracteres):
${scraped.bodyText || 'No disponible'}
Señales de precios detectadas: ${scraped.pricingSignals || 'Ninguna'}`
    : `=== ANÁLISIS DE SU PÁGINA WEB ===
No se pudo analizar la página web (URL no proporcionada o inaccesible).`;

  return `Eres un especialista en ventas B2B para una agencia de IA llamada Lambda.
Tu tarea es puntuar este prospecto del 1 al 100 según su potencial como cliente.

=== DATOS DEL FORMULARIO ===
Nombre: ${nombre}
Empresa: ${empresa}
Email: ${email}
Presupuesto declarado: ${presupuesto}
Información adicional: ${info || 'No proporcionada'}
URL de la empresa: ${url || 'No proporcionada'}

${scrapedSection}

=== CRITERIOS DE PUNTUACIÓN ===
Evalúa los siguientes factores:
1. Naturaleza B2B: ¿es claramente una empresa que vende a otras empresas? (+20 pts si sí)
2. Presupuesto declarado: ¿está en rango para servicios de IA a medida? (< $1k = muy bajo, $1k–$5k = bajo, $5k–$20k = medio, $20k+ = alto)
3. Señales de tamaño: ¿parece una empresa con recursos? (web profesional, dominio corporativo, etc.)
4. Urgencia y ajuste: ¿el texto adicional indica un problema real que Lambda puede resolver?
5. Potencial de upsell: ¿el negocio sugiere proyectos recurrentes o de alto valor?

=== FORMATO DE RESPUESTA ===
Responde ÚNICAMENTE con este JSON exacto, sin ningún markdown, sin bloques de código, sin texto adicional:
{"puntuacion":<número 1-100>,"nivel":"<ALTO|MEDIO|BAJO>","razonamiento":"<2-3 oraciones explicando la puntuación>","factores_positivos":["<factor>"],"factores_negativos":["<factor>"]}`;
}

async function callGemini(prompt) {
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  const modelFallbacks = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-flash-lite-latest'];

  for (const modelName of modelFallbacks) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName });
      const result = await model.generateContent(prompt);
      const text = result.response.text().replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(text);
      console.log(`Gemini scored with ${modelName}: ${parsed.puntuacion}/100 (${parsed.nivel})`);
      return parsed;
    } catch (err) {
      console.warn(`Gemini ${modelName} unavailable: ${err.message.slice(0, 80)}`);
    }
  }

  console.error('All Gemini models failed — using default score.');
  return {
    puntuacion: 50,
    nivel: 'MEDIO',
    razonamiento: 'Análisis de IA no disponible en este momento.',
    factores_positivos: [],
    factores_negativos: []
  };
}

async function saveToAirtable(record) {
  try {
    const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(process.env.AIRTABLE_BASE_ID);
    await base(process.env.AIRTABLE_TABLE_NAME).create([{ fields: record }]);
    console.log('Lead saved to Airtable successfully.');
  } catch (err) {
    console.error('Airtable error:', err.message);
  }
}

app.post('/api/submit', async (req, res) => {
  try {
    const { nombre, empresa, email, url, presupuesto, info } = req.body;

    if (!nombre || !empresa || !email || !presupuesto) {
      return res.status(400).json({ success: false, message: 'Faltan campos obligatorios.' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, message: 'El correo electrónico no es válido.' });
    }

    let scraped = null;
    let normalizedUrl = url?.trim() || '';
    if (normalizedUrl) {
      if (!/^https?:\/\//i.test(normalizedUrl)) {
        normalizedUrl = 'https://' + normalizedUrl;
      }
      scraped = await scrapeWebsite(normalizedUrl);
    }

    const prompt = buildGeminiPrompt({ nombre, empresa, email, presupuesto, info, url: normalizedUrl }, scraped);
    const scoring = await callGemini(prompt);

    const airtableRecord = {
      'Nombre': nombre,
      'Empresa': empresa,
      'Email': email,
      'URL': normalizedUrl,
      'Presupuesto': presupuesto,
      'Info adicional': info || '',
      'Web titulo': scraped?.title || '',
      'Web descripcion': scraped?.description || '',
      'Web contenido': (scraped?.bodyText || '').slice(0, 1000),
      'Puntuacion IA': scoring.puntuacion,
      'Nivel': scoring.nivel,
      'Razonamiento IA': scoring.razonamiento,
      'Factores positivos': (scoring.factores_positivos || []).join(', '),
      'Factores negativos': (scoring.factores_negativos || []).join(', '),
      'Fecha': new Date().toISOString()
    };

    await saveToAirtable(airtableRecord);

    res.json({
      success: true,
      message: '¡Gracias! Hemos recibido tu solicitud y nos pondremos en contacto pronto.'
    });

  } catch (err) {
    console.error('Submit error:', err.message);
    res.status(500).json({ success: false, message: 'Error interno del servidor. Por favor, inténtalo de nuevo.' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Lambda backend running on http://localhost:${PORT}`);
});
