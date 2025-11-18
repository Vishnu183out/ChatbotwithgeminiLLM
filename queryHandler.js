import { GoogleGenAI } from '@google/genai';
import { embedText } from './embedder.js';
import { querySimilarVectors } from './vectorStore.js';
import dotenv from 'dotenv';
dotenv.config();

const ai = new GoogleGenAI({apiKey: process.env.GEMINI_API_KEY});
const AEM_PUBLISH_URL = process.env.AEM_PUBLISH_URL || 'http://localhost:4502';
const MAX_CONTEXT_LENGTH = 500;
const MAX_DOCS = 10;
const MODEL_NAME = 'gemini-2.5-flash'; 

function ensureArray(input) {
  if (Array.isArray(input)) return input;
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function extractRelevantSnippets(docs, query, maxSnippets = 3, snippetLength = 500) {
  const queryTerms = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
  const snippets = [];

  docs.forEach(doc => {
    const text = doc.text || '';
    queryTerms.forEach(term => {
      const index = text.toLowerCase().indexOf(term);
      if (index !== -1) {
        const snippet = text.slice(index, index + snippetLength);
        snippets.push(`📍 Match for "${term}":\n${snippet}`);
      }
    });
  });

  return snippets.slice(0, maxSnippets).join('\n\n');
}

export async function handleQuery(userQuestion) {
  const questionEmbedding = await embedText(userQuestion);
  const topDocs = await querySimilarVectors(questionEmbedding);

  const filteredDocs = topDocs.filter(doc => {
    const path = doc.path || doc.metadata?.path || '';
    return typeof path === 'string' && !/\/errors\//.test(path);
  });

  const limitedDocs = filteredDocs.slice(0, MAX_DOCS);
  if (!limitedDocs?.length) {
    return {
      answers: [{ type: 'text', content: "Sorry, I couldn't find any relevant information." }]
    };
  }

  const wantsImages = /image|photo|picture|pic/i.test(userQuestion);
  const wantsVideos = /video|watch|play|clip|movie/i.test(userQuestion);
  const wantsNavigation = /\b(go to|navigate|open|take me to|previous|back|forward)\b/i.test(userQuestion);
  const wantsPageAction = /\b(scroll|click|submit|fill)\b/i.test(userQuestion);

  // 🔹 Extract unique image paths
  const imgs = [
    ...new Set(
      topDocs.flatMap(doc => {
        const directImages = ensureArray(doc.images || doc.metadata?.images);
        const damMatches = (doc.text || doc.metadata?.text || '').match(/\/content\/dam[^\s"]+/g) || [];
        return [...directImages, ...damMatches];
      })
    )
  ];

  const highlightedSnippets = extractRelevantSnippets(topDocs, userQuestion);

  const context = limitedDocs
    .map(doc => {
      const title = doc.title || doc.metadata?.title || '';
      const path = doc.path || doc.metadata?.path || '';
      const rawText = doc.text || doc.metadata?.text || '';
      const isPdf = doc.metadata?.pdf === true || /\.pdf$/.test(path);
      const text = typeof rawText === 'string'
        ? rawText.slice(0, isPdf ? 1000 : MAX_CONTEXT_LENGTH)
        : '';
      const pdfNote = isPdf ? ' (PDF source)' : '';
      return `Title: ${title}${pdfNote}\nPath: ${path}\nContent:\n${text}`;
    })
    .join('\n\n');

  let systemInstruction = '';
  let responseSchema = undefined;

  const actionResponseSchema = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['action', 'text'],
          description: 'The type of response item.'
        },
        action: {
          type: 'string',
          enum: ['navigate', 'back', 'forward', 'scroll', 'click', 'fill', 'submit'],
          description: 'The specific action to perform.'
        },
        url: { type: 'string', description: 'The path for the navigate action.' },
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'], description: 'The direction for the scroll action.' },
        selector: { type: 'string', description: 'The CSS selector for click/fill/submit.' },
        value: { type: 'string', description: 'The value to fill for the fill action.' },
        content: { type: 'string', description: 'The text content for a text response.' }
      },
      required: ['type']
    }
  };

  if (wantsNavigation || wantsPageAction) {
    systemInstruction = `You are a helpful website agent. Your response MUST be a JSON array of actions or text responses, following this schema.

Rules:
- For 'navigate' action, the 'url' MUST match one of the 'Path' values from the context.
- Do not invent paths.
- Always provide a 'selector' for 'click', 'fill', and 'submit' actions.
- If an action is requested but impossible, respond with a 'text' type item: { "type": "text", "content": "Sorry, I couldn't perform that action." }`;

    responseSchema = actionResponseSchema;
  } else {
    systemInstruction = `You are a helpful assistant. Use the context provided below to answer the user's question about this website.

Context Details:
- Some content may come from PDFs; if relevant, prioritize that information.
- Avoid phrases like "no information" or "not available" unless you are absolutely certain that the context contains nothing relevant.
- Do not make up information.`;
  }

  const promptContent = `${highlightedSnippets}\n\nContext:\n${context}\n\nQuestion:\n${userQuestion}`;

  // --- Gemini API Call ---
  let gptAnswer = '';
  try {
    const generationConfig = responseSchema ? { responseMimeType: 'application/json', responseSchema } : {};

    // Use stream or single call based on preference. Using single call for simplicity in this conversion.
    const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: [{ role: 'user', parts: [{ text: promptContent }] }],
        config: {
            systemInstruction,
            ...generationConfig
        }
    });
    gptAnswer = response.text;

  } catch (e) {
    console.error('Gemini API Error:', e);
    gptAnswer = 'Sorry, an error occurred while generating the response.';
  }

  const answers = [];

  if (gptAnswer) {
    try {
      const parsed = JSON.parse(gptAnswer);
      const parsedArray = Array.isArray(parsed) ? parsed : [parsed];

      parsedArray.forEach(item => {
        if (item.type === 'action' && item.action === 'navigate' && item.url) {
          let cleanUrl = item.url;
          if (cleanUrl.startsWith('/content/') && !cleanUrl.endsWith('.html')) {
            cleanUrl += '.html';
          }
          item.url = `${AEM_PUBLISH_URL}${cleanUrl}`;
        }
        answers.push(item);
      });
    } catch (e) {
      const fallbackDoc = topDocs[0];
      const fallbackPath = fallbackDoc.path;
      const fallbackUrl = fallbackDoc.url ||
        (fallbackPath ? `${AEM_PUBLISH_URL}${fallbackPath}.html` : AEM_PUBLISH_URL);

      const vagueResponseRegex = /\b(no information|not available|sorry|cannot find|nothing relevant|no context)\b/i;
      if (vagueResponseRegex.test(gptAnswer)) {
        answers.push({ type: 'text', content: gptAnswer });
      } else {
        const enrichedAnswer = `${gptAnswer}\n\n👉 Visit this page for more information: ${fallbackUrl}`;
        answers.push({ type: 'text', content: enrichedAnswer });
      }
    }
  }

  const vagueResponseRegex = /\b(no information|not available|sorry|cannot find|nothing relevant|no context)\b/i;
  const isVague = answers.every(a =>
    a.type === 'text' && vagueResponseRegex.test(a.content)
  );

  const fallbackDoc = topDocs[0];
  const fallbackText = fallbackDoc.text || fallbackDoc.metadata?.text || 'No relevant content found.';
  const fallbackPath = fallbackDoc.path || fallbackDoc.metadata?.path;
  const fallbackUrl = fallbackDoc.url || fallbackDoc.metadata?.url ||
    (fallbackPath ? `${AEM_PUBLISH_URL}${fallbackPath}.html` : AEM_PUBLISH_URL);

  const fallbackAlreadyIncluded = answers.some(a =>
    a.type === 'text' && a.content.includes(fallbackText.slice(0, 50))
  );

  const pdfDocs = limitedDocs.filter(doc =>
    doc.metadata?.pdf === true || /\.pdf$/.test(doc.path || doc.metadata?.path || '')
  );

  const uniquePdfMap = new Map();
  pdfDocs.forEach(doc => {
    const url = doc.metadata?.url || doc.path;
    if (url && !uniquePdfMap.has(url)) {
      uniquePdfMap.set(url, {
        title: doc.title || doc.metadata?.title || 'PDF Document',
        url: url.startsWith('http') ? url : `${AEM_PUBLISH_URL}${url}`
      });
    }
  });

  const uniquePdfs = Array.from(uniquePdfMap.values());

  // PDF handling logic
  if (isVague && pdfDocs.length > 0) {
    const topPdf = pdfDocs[0];
    const snippet = topPdf.text?.slice(0, 300) || 'No snippet available.';
    const pdfUrl = topPdf.metadata?.url || topPdf.path;
    const fullPdfUrl = pdfUrl.startsWith('http') ? pdfUrl : `${AEM_PUBLISH_URL}${pdfUrl}`;
    answers.push({
      type: 'text',
      content: `📄 Here's a snippet from a related PDF:\n\n${snippet}\n\n🔗 [View PDF](${fullPdfUrl})`
    });
  } else if (uniquePdfs.length > 0) {
    answers.push({
      type: 'text',
      content: `📄 Additional reference:\n` +
        uniquePdfs.map(pdf => `• ${pdf.title} → [View PDF](${pdf.url})`).join('\n')
    });
  }

  if (!fallbackAlreadyIncluded && isVague && pdfDocs.length === 0) {
    answers.push({
      type: 'text',
      content: `${fallbackText}\n\n🔗 [Read more here](${fallbackUrl})`
    });
  }

  if (wantsImages && imgs.length > 0) {
    answers.push(
      ...imgs.map(img => ({
        type: 'image',
        src: img.startsWith('http') ? img : `${AEM_PUBLISH_URL}${img}`, // Added check for full URL
        alt: 'AEM DAM asset',
        link: `${AEM_PUBLISH_URL}${topDocs[0]?.path || ''}.html`
      }))
    );
  }

  if (wantsVideos) {
    const vids = [
      ...new Set(
        topDocs.flatMap(doc => {
          const directVideos = ensureArray(doc.videos || doc.metadata?.videos);
          const damMatches = (doc.text || doc.metadata?.text || '').match(/\/content\/dam[^\s"]+\.mp4/g) || [];
          return [...directVideos, ...damMatches];
        })
      )
    ];

    if (vids.length > 0) {
      answers.push(
        ...vids.map(video => ({
          type: 'video',
          src: video.startsWith('http') ? video : `${AEM_PUBLISH_URL}${video}`, // Added AEM_PUBLISH_URL
          alt: 'AEM DAM Video Asset',
          link: `${AEM_PUBLISH_URL}${topDocs[0]?.path || ''}.html`
        }))
      );
    }
  }

  return { answers };
}
