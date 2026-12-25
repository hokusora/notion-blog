// src/services/notion.js
// Client-side service communicating with secure backend /api routes with graceful fallback

import { MOCK_ARTICLES, MOCK_CATEGORIES, findMockArticleByPath } from "./mockData";
import { hasRecentUpload } from "../utils/notionUpload";

export const getArticles = async () => {
  try {
    const res = await fetch("/api/posts", {
      cache: "no-store",
      headers: {
        "Pragma": "no-cache",
        "Cache-Control": "no-cache",
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP error! status: ${res.status}`);
    }
    const data = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      return data;
    }
    return MOCK_ARTICLES;
  } catch (error) {
    console.warn("Could not fetch articles from Notion API, using fallback data:", error);
    return MOCK_ARTICLES;
  }
};

export const getArticleBySlug = async (slug, { refresh = false } = {}) => {
  try {
    const effectiveRefresh = refresh || hasRecentUpload();
    const cleanSlug = String(slug || "").trim().replace(/^\/+|\/+$/g, "");
    const query = effectiveRefresh
      ? `/api/post?slug=${encodeURIComponent(cleanSlug)}&refresh=true`
      : `/api/post?slug=${encodeURIComponent(cleanSlug)}`;
    const res = await fetch(
      query,
      effectiveRefresh
        ? {
            cache: "no-store",
            headers: {
              Pragma: "no-cache",
              "Cache-Control": "no-cache",
            },
          }
        : undefined
    );
    if (!res.ok) {
      throw new Error(`HTTP error! status: ${res.status}`);
    }
    const data = await res.json();
    if (data && data.fields) {
      return data;
    }
    return findMockArticleByPath(cleanSlug);
  } catch (error) {
    console.warn(`Could not fetch article '${slug}' from Notion API, using fallback data:`, error);
    return findMockArticleByPath(slug);
  }
};

export const getArticlesByCategory = async (categorySlug) => {
  try {
    const res = await fetch(`/api/posts?category=${encodeURIComponent(categorySlug)}`, {
      cache: "no-store",
      headers: {
        "Pragma": "no-cache",
        "Cache-Control": "no-cache",
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP error! status: ${res.status}`);
    }
    const data = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      return data;
    }
  } catch (error) {
    console.warn(`Could not fetch articles for category '${categorySlug}' from Notion API:`, error);
  }

  // Client-side fallback filter
  return MOCK_ARTICLES.filter((item) => {
    const cat = item.fields.category;
    if (Array.isArray(cat)) {
      return cat.some((c) => c?.fields?.slug === categorySlug);
    }
    return cat?.fields?.slug === categorySlug;
  });
};

export const getCategories = async () => {
  try {
    const res = await fetch("/api/categories");
    if (!res.ok) {
      throw new Error(`HTTP error! status: ${res.status}`);
    }
    const data = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      return data;
    }
    return MOCK_CATEGORIES;
  } catch (error) {
    console.warn("Could not fetch categories from Notion API, using fallback data:", error);
    return MOCK_CATEGORIES;
  }
};
