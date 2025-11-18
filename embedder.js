import { GoogleGenerativeAI } from "@google/generative-ai";
import dotenv from "dotenv";

dotenv.config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

export async function embedText(text) {
  if (!text || typeof text !== "string" || text.trim() === "") {
    console.warn("Attempted to embed empty or non-string input. Returning empty vector.");
    return [];
  }

  try {
    const model = genAI.getGenerativeModel({ model: "embedding-001" });
    const result = await model.embedContent(text);
    return result.embedding.values || [];
  } catch (error) {
    console.error("Gemini Embedding Error:", error.message);
    return [];
  }
}
