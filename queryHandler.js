// queryHandler.js
import { embedText } from './embedder.js';
import { querySimilarVectors } from './vectorStore.js';
import OpenAI from 'openai';
import dotenv from 'dotenv';
dotenv.config();

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const AEM_PUBLISH_URL = process.env.AEM_PUBLISH_URL || 'http://localhost:4502';

export async function handleQuery(userQuestion) {
  const questionEmbedding = await embedText(userQuestion);
  const topDocs = await querySimilarVectors(questionEmbedding);

  if (!topDocs?.length) {
    return {
      answers: [{ type: 'text', content: "Sorry, I couldn't find any relevant information." }]
    };
  }

  const wantsImages = /image|photo|picture|pic/i.test(userQuestion);
  const wantsNavigation = /\b(go to|navigate|open|take me to|previous|back|forward)\b/i.test(userQuestion);
  const wantsPageAction = /\b(scroll|click|submit|fill)\b/i.test(userQuestion);

  // 🔹 Extract unique image paths
  const imgs = [
    ...new Set(
      topDocs.flatMap(doc => {
        const directImages = doc.images || [];
        const damMatches = doc.text?.match(/\/content\/dam[^\s"]+/g) || [];
        return [...directImages, ...damMatches];
      })
    )
  ];

  // 🔹 Build context for GPT
  const context = topDocs
    .map(d => `Title: ${d.title}\nPath: ${d.path || ''}\nDescription: ${d.description || ''}`)
    .join('\n\n');

  let gptAnswer = '';

  // 🔹 Choose GPT mode
  if (wantsNavigation || wantsPageAction) {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4',
      messages: [
        {
          role: 'system',
          content: `You are a helpful website agent. Respond ONLY with a JSON object.

Supported actions:
1. Navigate: { "type": "action", "action": "navigate", "url": "<path>" }
   Also: { "type": "action", "action": "back" } or "forward"

2. Scroll: { "type": "action", "action": "scroll", "direction": "up|down|top|bottom" }

3. Click: { "type": "action", "action": "click", "selector": "<CSS selector>" }

4. Fill: { "type": "action", "action": "fill", "selector": "<CSS selector>", "value": "<text>" }

5. Submit: { "type": "action", "action": "submit", "selector": "<CSS selector>" }

Rules:
- For navigation, <path> MUST match one of the "Path" values from context.
- Do not invent paths.
- Always provide a selector for click/fill/submit.
- If no action is possible, respond as: { "type": "text", "content": "Sorry, I couldn’t perform that action." }`
        },
        {
          role: 'user',
          content: `Context:\n${context}\n\nQuestion:\n${userQuestion}`
        }
      ],
      stream : true
    });
    for await (const chunk of completion) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) gptAnswer += delta;
    }
    //gptAnswer = completion.choices[0]?.message?.content || '';
  } else {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4',
      messages: [
        {
          role: 'system',
          content: 'You are a helpful assistant. Use the context to answer questions about this website.'
        },
        {
          role: 'user',
          content: `Context:\n${context}\n\nQuestion:\n${userQuestion}`
        }
      ],
      stream: true
    });
    //gptAnswer = completion.choices[0]?.message?.content || '';
    for await (const chunk of completion) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) gptAnswer += delta;
    }
  }

  // 🔹 Parse GPT response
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
      answers.push({ type: 'text', content: gptAnswer });
    }
  }

  // 🔹 Add image responses
  if (wantsImages && imgs.length > 0) {
    answers.push(
      ...topDocs.flatMap(doc =>
        (doc.images || []).map(img => ({
          type: 'image',
          src: `${AEM_PUBLISH_URL}${img}`,
          alt: doc.title || 'AEM DAM asset',
          link: `${AEM_PUBLISH_URL}${doc.path}.html`
        }))
      )
    );
  }

  return { answers };
}