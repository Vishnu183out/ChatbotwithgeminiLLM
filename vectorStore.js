import { Pinecone } from '@pinecone-database/pinecone';
import dotenv from 'dotenv';
dotenv.config();

const pinecone = new Pinecone({
  apiKey: process.env.PINECONE_API_KEY,
});

const index = pinecone.index(process.env.PINECONE_INDEX);
console.log(index.dimension); 
export async function upsertVectors(documents) {
  const vectors = documents.map(doc => {
    const cf = doc.contentFragmentData || {};

    return {
      id: doc.path,
      values: doc.embedding,
      metadata: {
        title: doc.title || '',
        path: doc.path || '',
        text: doc.text || '',
        cfTitle: cf.title || '',
        cfSlug: cf.slug || '',
        cfAuthor: cf.author || '',
        cfMain: cf.main || '',
        tags: doc.tags?.join(', ') || '',
        // Add images as a JSON string so Pinecone stores them properly
        images: doc.images && doc.images.length > 0 ? JSON.stringify(doc.images) : '[]'
      }
    };
  });

  await index.upsert(vectors);
}

export async function querySimilarVectors(embedding, topK = 3) {
  const queryResult = await index.query({
    vector: embedding,
    topK,
    includeMetadata: true,
  });

  // Parse images JSON string back into array
  return queryResult.matches.map(m => {
    const metadata = m.metadata;
    return {
      ...metadata,
      images: metadata.images ? JSON.parse(metadata.images) : []
    };
  });
}
