// ==========================================
// DOCUMIND - RAG DOCUMENT ASSISTANT
// Backend Server
// ==========================================

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const pdfParse = require("pdf-parse");
const { GoogleGenAI } = require("@google/genai");

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const cookieParser = require("cookie-parser");

const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// ==========================================
// MIDDLEWARE
// ==========================================

app.use(cors({
    origin: true,
    credentials: true
}));

// IMPORTANT: Parse JSON before API routes
app.use(express.json());

// Also support form submissions
app.use(express.urlencoded({ extended: true }));

app.use(cookieParser());

// ==========================================
// GOOGLE GEMINI CONFIGURATION
// ==========================================

if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is missing from .env");
}

if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is missing from .env");
}

const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
});

const GENERATION_MODEL = "gemini-3.5-flash-lite";
const EMBEDDING_MODEL = "gemini-embedding-001";

// ==========================================
// USER DATABASE
// ==========================================

const usersFile = path.join(__dirname, "users.json");

if (!fs.existsSync(usersFile)) {
    fs.writeFileSync(usersFile, JSON.stringify([], null, 2));
}

function getUsers() {
    return JSON.parse(fs.readFileSync(usersFile, "utf8"));
}

function saveUsers(users) {
    fs.writeFileSync(usersFile, JSON.stringify(users, null, 2));
}

// ==========================================
// JWT AUTHENTICATION
// ==========================================

function authenticateToken(req, res, next) {

    const token = req.cookies.token;

    if (!token) {
        return res.status(401).json({
            message: "Please login first."
        });
    }

    try {

        const decoded = jwt.verify(
            token,
            process.env.JWT_SECRET
        );

        req.user = decoded;

        next();

    } catch (error) {

        return res.status(401).json({
            message: "Session expired. Please login again."
        });

    }
}

// ==========================================
// STATIC FILES
// ==========================================

// Do not automatically serve index.html at "/"
app.use(express.static(
    path.join(__dirname, "public"),
    { index: false }
));

// ==========================================
// LOGIN PAGE
// ==========================================

app.get("/", (req, res) => {

    res.sendFile(
        path.join(__dirname, "public", "login.html")
    );

});

// ==========================================
// REGISTER API
// ==========================================

app.post("/api/register", async (req, res) => {

    try {

        const { name, email, password } = req.body || {};

        if (!name || !email || !password) {

            return res.status(400).json({
                message: "Please fill in all fields."
            });

        }

        if (password.length < 8) {

            return res.status(400).json({
                message: "Password must contain at least 8 characters."
            });

        }

        const users = getUsers();

        const existingUser = users.find(
            user => user.email.toLowerCase() === email.toLowerCase()
        );

        if (existingUser) {

            return res.status(409).json({
                message: "An account with this email already exists."
            });

        }

        const hashedPassword = await bcrypt.hash(password, 12);

        const newUser = {

            id: Date.now().toString(),

            name: name.trim(),

            email: email.trim().toLowerCase(),

            password: hashedPassword

        };

        users.push(newUser);

        saveUsers(users);

        res.status(201).json({
            message: "Registration successful. Please login."
        });

    } catch (error) {

        console.error("Registration error:", error);

        res.status(500).json({
            message: "Registration failed."
        });

    }

});

// ==========================================
// LOGIN API
// ==========================================

app.post("/api/login", async (req, res) => {

    try {

        const { email, password } = req.body || {};

        if (!email || !password) {

            return res.status(400).json({
                message: "Please enter your email and password."
            });

        }

        const users = getUsers();

        const user = users.find(
            u => u.email === email.trim().toLowerCase()
        );

        if (!user) {

            return res.status(401).json({
                message: "Invalid email or password."
            });

        }

        const passwordMatch = await bcrypt.compare(
            password,
            user.password
        );

        if (!passwordMatch) {

            return res.status(401).json({
                message: "Invalid email or password."
            });

        }

        const token = jwt.sign(
            {
                id: user.id,
                email: user.email,
                name: user.name
            },
            process.env.JWT_SECRET,
            {
                expiresIn: "1d"
            }
        );

        res.cookie("token", token, {

            httpOnly: true,

            secure: process.env.NODE_ENV === "production",

            sameSite: "lax",

            path: "/",

            maxAge: 24 * 60 * 60 * 1000

        });

        res.json({

            message: "Login successful.",

            name: user.name

        });

    } catch (error) {

        console.error("Login error:", error);

        res.status(500).json({
            message: "Login failed. Please try again."
        });

    }

});

// ==========================================
// CHECK LOGIN SESSION
// ==========================================

app.get("/api/me", authenticateToken, (req, res) => {

    res.json({

        loggedIn: true,

        name: req.user.name,

        email: req.user.email

    });

});

// ==========================================
// LOGOUT API
// ==========================================

app.post("/api/logout", authenticateToken, (req, res) => {

    res.clearCookie("token", {

        httpOnly: true,

        secure: process.env.NODE_ENV === "production",

        sameSite: "lax",

        path: "/"

    });

    res.json({
        message: "Logged out successfully."
    });

});

// ==========================================
// PDF UPLOAD CONFIGURATION
// ==========================================

const storage = multer.memoryStorage();

const upload = multer({

    storage: storage,

    limits: {
        fileSize: 15 * 1024 * 1024
    },

    fileFilter: (req, file, cb) => {

        if (file.mimetype === "application/pdf") {

            cb(null, true);

        } else {

            cb(new Error("Only PDF files are allowed."));

        }

    }

});

// ==========================================
// DOCUMENT STORAGE
// ==========================================

// Prototype: one document is stored in memory.
// It will be lost when the server restarts.

let documentChunks = [];

let uploadedFileName = "";

// ==========================================
// SPLIT TEXT INTO CHUNKS
// ==========================================

function splitIntoChunks(text, chunkSize = 1000, overlap = 150) {
    const chunks = [];
    let start = 0;

    while (start < text.length) {
        const end = start + chunkSize;
        const chunk = text.slice(start, end).trim();

        if (chunk.length > 0) {
            chunks.push({
                text: chunk,
                startPosition: start
            });
        }

        start += chunkSize - overlap;
    }

    return chunks;
}

// ==========================================
// CREATE EMBEDDING
// ==========================================

async function createEmbedding(text, taskType) {

    const result = await ai.models.embedContent({

        model: EMBEDDING_MODEL,

        contents: text,

        config: {
            taskType: taskType
        }

    });

    return result.embeddings[0].values;

}

// ==========================================
// COSINE SIMILARITY
// ==========================================

function cosineSimilarity(a, b) {

    let dotProduct = 0;

    let magnitudeA = 0;

    let magnitudeB = 0;

    for (let i = 0; i < a.length; i++) {

        dotProduct += a[i] * b[i];

        magnitudeA += a[i] * a[i];

        magnitudeB += b[i] * b[i];

    }

    return dotProduct /
        (Math.sqrt(magnitudeA) * Math.sqrt(magnitudeB));

}

// ==========================================
// UPLOAD PDF API
// ==========================================

app.post(
    "/api/upload",
    authenticateToken,
    upload.single("pdf"),
    async (req, res) => {

        try {

            if (!req.file) {

                return res.status(400).json({
                    message: "Please upload a PDF file."
                });

            }

            const pageTexts = [];

const pdfData = await pdfParse(req.file.buffer, {
    pagerender: async function (pageData) {
        const textContent = await pageData.getTextContent();

        let pageText = "";
        let lastY = null;

        for (const item of textContent.items) {
            if (lastY !== item.transform[5]) {
                pageText += "\n";
            }

            pageText += item.str + " ";
            lastY = item.transform[5];
        }

        pageTexts.push(pageText);
        return pageText;
    }
});

const extractedText = pageTexts.join("\n");
            if (!extractedText.trim()) {

                return res.status(400).json({
                    message: "No readable text found in this PDF."
                });

            }

            const chunks = splitIntoChunks(extractedText);

const pagePositions = [];
let currentPosition = 0;

pageTexts.forEach((pageText, index) => {
    pagePositions.push({
        pageNumber: index + 1,
        start: currentPosition
    });

    currentPosition += pageText.length + 1;
});

const newDocumentChunks = [];

for (let i = 0; i < chunks.length; i++) {

    const chunkText = chunks[i].text;

    const pageInfo = [...pagePositions]
        .reverse()
        .find(page => page.start <= chunks[i].startPosition);

    const embedding = await createEmbedding(
        chunkText,
        "RETRIEVAL_DOCUMENT"
    );

    newDocumentChunks.push({

        text: chunkText,

        embedding: embedding,

        chunkNumber: i + 1,

        pageNumber: pageInfo ? pageInfo.pageNumber : 1

    });
}

            documentChunks = newDocumentChunks;

            uploadedFileName = req.file.originalname;

            res.json({

                message: "PDF uploaded successfully.",

                filename: uploadedFileName,

                pages: pdfData.numpages,

                chunks: documentChunks.length

            });

        } catch (error) {

            console.error("Upload error:", error);

            res.status(500).json({
                message: "Unable to process PDF."
            });

        }

    }
);

// ==========================================
// ASK YOUR DOCUMENT API
// ==========================================

app.post("/api/ask", authenticateToken, async (req, res) => {

    try {

        const { question } = req.body || {};

        if (!question || !question.trim()) {

            return res.status(400).json({
                message: "Please enter a question."
            });

        }

        if (documentChunks.length === 0) {

            return res.status(400).json({
                message: "Please upload a PDF first."
            });

        }

        const queryEmbedding = await createEmbedding(
            question,
            "RETRIEVAL_QUERY"
        );

        const relevantChunks = documentChunks.map(chunk => ({

            ...chunk,

            score: cosineSimilarity(
                queryEmbedding,
                chunk.embedding
            )

        }));

        relevantChunks.sort(
            (a, b) => b.score - a.score
        );

        const selectedChunks = relevantChunks
            .filter(chunk => chunk.score >= 0.60)
            .slice(0, 4);

        if (selectedChunks.length === 0) {

            return res.json({

                answer: "The answer was not found in the uploaded document.",

                sources: []

            });

        }

        const context = selectedChunks.map(chunk => {

            return `Source ${chunk.chunkNumber}:\n${chunk.text}`;

        }).join("\n\n");

        const prompt = `
You are DocuMind, an intelligent AI document assistant.

Your task is to answer the user's question using ONLY the information available in the provided document context.

IMPORTANT RULES:
1. Never invent or assume information.
2. Do not use outside knowledge.
3. If the answer is not available in the document, clearly state:
   "The answer was not found in the uploaded document."
4. Use simple, student-friendly language.
5. Explain concepts clearly and logically.
6. Avoid unnecessarily long paragraphs.
7. Use proper headings, bullet points and numbered steps.
8. Do not repeat the same information.

ANSWER FORMAT:

1. DIRECT ANSWER
   - Start with a clear and direct answer to the question.

2. INTRODUCTION
   - Briefly introduce the topic or concept.

3. DETAILED EXPLANATION
   - Explain the concept step by step.
   - Use numbered points wherever appropriate.
   - Explain technical terms in simple language.

4. KEY POINTS
   - Highlight the most important information.
   - Use bullet points.

5. EXAMPLE
   - Provide an example only if it is supported by the document.
   - If the document contains no example, do not invent one.

6. CONCLUSION
   - Give a short summary of the answer.

ADDITIONAL INSTRUCTIONS:
- Adapt the answer length according to the complexity of the question.
- For simple questions, provide a short and direct answer.
- For detailed questions, explain thoroughly.
- For comparison questions, use a table whenever appropriate.
- For process-related questions, explain in sequential steps.
- For definitions, provide the definition first.
- Include formulas or technical terms when they appear in the document.

DOCUMENT CONTEXT:
${context}

USER QUESTION:
${question}

Generate a clear, accurate, well-structured and professional answer.
`;

        const result = await ai.models.generateContent({

            model: GENERATION_MODEL,

            contents: prompt

        });

        const answer = result.text;

        const sources = selectedChunks.map(chunk => ({

    chunkNumber: chunk.chunkNumber,

    pageNumber: chunk.pageNumber,

    score: chunk.score,

    text: chunk.text

}));

        res.json({

            answer: answer,

            sources: sources

        });

    } catch (error) {

        console.error("Question error:", error);

        res.status(500).json({
            message: "Unable to answer your question."
        });

    }

});

// ==========================================
// SMART SUMMARY API
// ==========================================

app.post("/api/summary", authenticateToken, async (req, res) => {

    try {

        if (documentChunks.length === 0) {

            return res.status(400).json({
                message: "Please upload a PDF first."
            });

        }

        const fullText = documentChunks
            .map(chunk => chunk.text)
            .join("\n\n");

        const prompt = `
You are DocuMind, an intelligent document assistant.

Create a well-organized summary of the following document.

Include:

1. Main topic
2. Important points
3. Key concepts
4. Important details
5. Conclusion

Use simple and clear language.

DOCUMENT:
${fullText}
`;

        const result = await ai.models.generateContent({

            model: GENERATION_MODEL,

            contents: prompt

        });

        res.json({

            summary: result.text

        });

    } catch (error) {

        console.error("Summary error:", error);

        res.status(500).json({
            message: "Unable to generate summary."
        });

    }

});

// ==========================================
// EXPLAIN SIMPLY API
// ==========================================

app.post("/api/explain", authenticateToken, async (req, res) => {

    try {

        const { topic } = req.body || {};

        if (!topic || !topic.trim()) {

            return res.status(400).json({
                message: "Please enter a topic to explain."
            });

        }

        if (documentChunks.length === 0) {

            return res.status(400).json({
                message: "Please upload a PDF first."
            });

        }

        const fullText = documentChunks
            .map(chunk => chunk.text)
            .join("\n\n");

        const prompt = `
You are DocuMind, a friendly learning assistant.

Explain the following topic using information from the uploaded document.

TOPIC:
${topic}

DOCUMENT:
${fullText}

Explain using:

1. Simple English
2. Step-by-step explanation
3. A real-life example
4. Important points to remember

Make the explanation easy for beginners.

Do not invent facts that are not supported by the document.
`;

        const result = await ai.models.generateContent({

            model: GENERATION_MODEL,

            contents: prompt

        });

        res.json({

            explanation: result.text

        });

    } catch (error) {

        console.error("Explanation error:", error);

        res.status(500).json({
            message: "Unable to explain this topic."
        });

    }

});

// ==========================================
// ERROR HANDLING
// ==========================================

app.use((err, req, res, next) => {

    console.error("Server error:", err);

    if (err instanceof multer.MulterError) {

        return res.status(400).json({
            message: err.message
        });

    }

    res.status(500).json({

        message: err.message || "Something went wrong."

    });

});

// ==========================================
// START SERVER
// ==========================================

app.listen(PORT, () => {

    console.log("--------------------------------");

    console.log("DocuMind Server Started!");

    console.log(`Open http://localhost:${PORT}`);

    console.log("--------------------------------");

});
