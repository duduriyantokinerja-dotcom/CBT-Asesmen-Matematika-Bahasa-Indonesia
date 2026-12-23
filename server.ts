import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { store, subscribeStoreEvents } from './server/store.ts';
import type { DifficultyLevel, Question } from './shared/types.ts';

const PORT = Number(process.env.PORT || 3000);

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const app = express();
app.use(express.json({ limit: '5mb' }));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Bootstrap public data
app.get('/api/bootstrap', (_req, res) => {
  const settings = store.getSettings();
  const subjects = store.getSubjects();
  const exams = store.getExams();
  const questions = store.getQuestions();
  const questionCountBySubject: Record<string, number> = {};
  for (const q of questions) {
    questionCountBySubject[q.subjectId] = (questionCountBySubject[q.subjectId] ?? 0) + 1;
  }
  res.json({
    settings: {
      schoolName: settings.schoolName,
      teacherName: settings.teacherName,
      teacherEmail: settings.teacherEmail,
      defaultPassingScore: settings.defaultPassingScore,
      autoQueueEmailOnSubmit: settings.autoQueueEmailOnSubmit,
      driveFolderId: settings.driveFolderId,
      driveFolderName: settings.driveFolderName,
      hasTeacherPin: Boolean(settings.teacherPin),
    },
    subjects,
    exams,
    questionCountBySubject,
    totalQuestions: questions.length,
  });
});

// Teacher settings
app.get('/api/settings', (_req, res) => {
  res.json(store.getSettings());
});

app.put('/api/settings', (req, res) => {
  const body = req.body ?? {};
  const patch: Record<string, unknown> = {};
  if (typeof body.schoolName === 'string' && body.schoolName.trim()) patch.schoolName = body.schoolName.trim();
  if (typeof body.teacherName === 'string') patch.teacherName = body.teacherName.trim();
  if (typeof body.teacherEmail === 'string' && body.teacherEmail.trim()) patch.teacherEmail = body.teacherEmail.trim();
  if (typeof body.defaultPassingScore === 'number') patch.defaultPassingScore = Math.max(0, Math.min(100, body.defaultPassingScore));
  if (typeof body.autoQueueEmailOnSubmit === 'boolean') patch.autoQueueEmailOnSubmit = body.autoQueueEmailOnSubmit;
  if (typeof body.teacherPin === 'string') patch.teacherPin = body.teacherPin.trim();
  if (typeof body.driveFolderId === 'string' || body.driveFolderId === null) patch.driveFolderId = body.driveFolderId;
  if (typeof body.driveFolderName === 'string' && body.driveFolderName.trim()) patch.driveFolderName = body.driveFolderName.trim();
  res.json(store.updateSettings(patch));
});

// Verify teacher PIN
app.post('/api/teacher/verify-pin', (req, res) => {
  const pin = String(req.body?.pin ?? '').trim();
  const current = store.getSettings().teacherPin;
  if (!current || pin === current) {
    res.json({ ok: true });
    return;
  }
  res.status(403).json({ ok: false, error: 'PIN pengajar tidak sesuai.' });
});

// Subjects CRUD
app.get('/api/subjects', (_req, res) => {
  res.json(store.getSubjects());
});

app.post('/api/subjects', (req, res) => {
  const { name, code, description } = req.body ?? {};
  if (!name || !code) {
    res.status(400).json({ error: 'Nama dan kode mata pelajaran wajib diisi.' });
    return;
  }
  res.status(201).json(store.addSubject({ name: String(name), code: String(code), description: description ? String(description) : '' }));
});

app.delete('/api/subjects/:id', (req, res) => {
  const ok = store.deleteSubject(req.params.id);
  if (!ok) {
    res.status(404).json({ error: 'Mata pelajaran tidak ditemukan.' });
    return;
  }
  res.json({ ok: true });
});

// Questions CRUD
app.get('/api/questions', (req, res) => {
  res.json(
    store.getQuestions({
      subjectId: req.query.subjectId ? String(req.query.subjectId) : undefined,
      difficulty: req.query.difficulty ? String(req.query.difficulty) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
    })
  );
});

app.post('/api/questions', (req, res) => {
  const body = req.body ?? {};
  if (!body.subjectId || !body.text || !Array.isArray(body.options) || body.options.length !== 4) {
    res.status(400).json({ error: 'Mata pelajaran, teks soal, dan 4 pilihan jawaban wajib diisi.' });
    return;
  }
  const correctIndex = Number(body.correctIndex);
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
    res.status(400).json({ error: 'Indeks kunci jawaban harus antara 0 (A) sampai 3 (D).' });
    return;
  }
  const created = store.addQuestion({
    subjectId: String(body.subjectId),
    topic: String(body.topic || 'Umum').trim(),
    grade: String(body.grade || 'VIII').trim(),
    difficulty: (['mudah', 'sedang', 'sulit'].includes(body.difficulty) ? body.difficulty : 'sedang') as DifficultyLevel,
    text: String(body.text).trim(),
    options: [
      String(body.options[0]).trim(),
      String(body.options[1]).trim(),
      String(body.options[2]).trim(),
      String(body.options[3]).trim(),
    ],
    correctIndex,
    explanation: String(body.explanation || '').trim(),
    source: body.source === 'ai' || body.source === 'import' ? body.source : 'manual',
  });
  res.status(201).json(created);
});

app.post('/api/questions/bulk', (req, res) => {
  const items = Array.isArray(req.body?.questions) ? req.body.questions : [];
  if (items.length === 0) {
    res.status(400).json({ error: 'Daftar soal tidak boleh kosong.' });
    return;
  }
  const valid: Array<Omit<Question, 'id' | 'createdAt'>> = [];
  for (const body of items) {
    if (!body?.subjectId || !body?.text || !Array.isArray(body.options) || body.options.length !== 4) continue;
    const correctIndex = Number(body.correctIndex);
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) continue;
    valid.push({
      subjectId: String(body.subjectId),
      topic: String(body.topic || 'Umum').trim(),
      grade: String(body.grade || 'VIII').trim(),
      difficulty: (['mudah', 'sedang', 'sulit'].includes(body.difficulty) ? body.difficulty : 'sedang') as DifficultyLevel,
      text: String(body.text).trim(),
      options: [
        String(body.options[0]).trim(),
        String(body.options[1]).trim(),
        String(body.options[2]).trim(),
        String(body.options[3]).trim(),
      ],
      correctIndex,
      explanation: String(body.explanation || '').trim(),
      source: body.source === 'ai' ? 'ai' : 'import',
    });
  }
  if (valid.length === 0) {
    res.status(400).json({ error: 'Tidak ada format soal valid yang dapat diimpor.' });
    return;
  }
  const added = store.addQuestionsBulk(valid);
  res.status(201).json({ count: added.length, questions: added });
});

app.put('/api/questions/:id', (req, res) => {
  const body = req.body ?? {};
  const patch: Partial<Omit<Question, 'id' | 'createdAt'>> = {};
  if (typeof body.subjectId === 'string') patch.subjectId = body.subjectId;
  if (typeof body.topic === 'string') patch.topic = body.topic.trim();
  if (typeof body.grade === 'string') patch.grade = body.grade.trim();
  if (['mudah', 'sedang', 'sulit'].includes(body.difficulty)) patch.difficulty = body.difficulty as DifficultyLevel;
  if (typeof body.text === 'string') patch.text = body.text.trim();
  if (Array.isArray(body.options) && body.options.length === 4) {
    patch.options = [
      String(body.options[0]).trim(),
      String(body.options[1]).trim(),
      String(body.options[2]).trim(),
      String(body.options[3]).trim(),
    ];
  }
  if (Number.isInteger(Number(body.correctIndex)) && Number(body.correctIndex) >= 0 && Number(body.correctIndex) <= 3) {
    patch.correctIndex = Number(body.correctIndex);
  }
  if (typeof body.explanation === 'string') patch.explanation = body.explanation.trim();
  const updated = store.updateQuestion(req.params.id, patch);
  if (!updated) {
    res.status(404).json({ error: 'Soal tidak ditemukan.' });
    return;
  }
  res.json(updated);
});

app.delete('/api/questions/:id', (req, res) => {
  const ok = store.deleteQuestion(req.params.id);
  if (!ok) {
    res.status(404).json({ error: 'Soal tidak ditemukan.' });
    return;
  }
  res.json({ ok: true });
});

app.post('/api/questions/auto-manage', (req, res) => {
  const subjectId = String(req.body?.subjectId || 'all');
  const result = store.autoManageQuestions(subjectId);
  res.json(result);
});

// Exams CRUD
app.get('/api/exams', (_req, res) => {
  res.json(store.getExams());
});

app.post('/api/exams', (req, res) => {
  const body = req.body ?? {};
  if (!body.title || !body.subjectId) {
    res.status(400).json({ error: 'Judul ujian dan mata pelajaran wajib diisi.' });
    return;
  }
  const exam = store.upsertExam(body);
  res.status(201).json(exam);
});

app.put('/api/exams/:id', (req, res) => {
  const body = req.body ?? {};
  if (!body.title || !body.subjectId) {
    res.status(400).json({ error: 'Judul ujian dan mata pelajaran wajib diisi.' });
    return;
  }
  const exam = store.upsertExam({ ...body, id: req.params.id });
  res.json(exam);
});

app.delete('/api/exams/:id', (req, res) => {
  const ok = store.deleteExam(req.params.id);
  if (!ok) {
    res.status(404).json({ error: 'Paket ujian tidak ditemukan.' });
    return;
  }
  res.json({ ok: true });
});

// AI Question Generator (server-side Gemini Interactions API)
app.post('/api/ai/generate-questions', async (req, res) => {
  const { subjectId, subjectName, grade, topic, material, count, difficulty, saveDirectly } = req.body ?? {};
  const requestedCount = Math.max(1, Math.min(50, Number(count || 10)));

  if (!material || String(material).trim().length < 15) {
    res.status(400).json({ error: 'Masukkan ringkasan materi minimal 15 karakter agar AI dapat membuat soal yang akurat.' });
    return;
  }

  if (!process.env.GEMINI_API_KEY) {
    res.status(500).json({ error: 'Kunci API Gemini belum terpasang pada panel Settings > Secrets.' });
    return;
  }

  const targetSubject = subjectName || store.getSubjects().find((s) => s.id === subjectId)?.name || 'Umum';
  const targetDifficulty =
    difficulty === 'mudah' || difficulty === 'sedang' || difficulty === 'sulit'
      ? difficulty
      : 'campuran (proporsional mudah, sedang, sulit)';

  // Chunk large requests (e.g., 25-50 questions) into safe batches of max 15
  const BATCH_SIZE = 15;
  const generatedAll: Array<{
    topic: string;
    difficulty: DifficultyLevel;
    text: string;
    options: [string, string, string, string];
    correctIndex: number;
    explanation: string;
  }> = [];

  try {
    let remaining = requestedCount;
    let batchIndex = 0;

    while (remaining > 0) {
      const batchCount = Math.min(BATCH_SIZE, remaining);
      batchIndex++;

      const existingSnippets = generatedAll
        .slice(-15)
        .map((g, i) => `${i + 1}. ${g.text.slice(0, 80)}`)
        .join('\n');

      const prompt = `Buat tepat ${batchCount} soal pilihan ganda (4 opsi A, B, C, D) berbahasa Indonesia yang berkualitas tinggi untuk jenjang SMP (Kelas ${grade || 'VIII'}).

Mata Pelajaran: ${targetSubject}
Topik Utama: ${topic || 'Sesuai materi'}
Tingkat Kesulitan: ${targetDifficulty}
Batch ke-${batchIndex}

MATERI ACUAN:
"""
${String(material).slice(0, 12000)}
"""
${existingSnippets ? `\nHindari mengulang atau memparafrase soal yang sudah dibuat berikut:\n${existingSnippets}\n` : ''}
Aturan ketat:
- Setiap soal wajib memiliki tepat 4 pilihan jawaban berbeda dan masuk akal (tanpa huruf "A." / "B." di awal teks pilihan).
- "correctIndex" adalah indeks angka 0 sampai 3 sesuai posisi jawaban benar.
- "difficulty" bernilai salah satu dari: "mudah", "sedang", atau "sulit".
- "explanation" berisi pembahasan singkat yang jelas dan edukatif (1-2 kalimat) agar siswa memahami letak kesalahannya.
- Distribusi posisi jawaban benar (0,1,2,3) harus acak dan merata.`;

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        system_instruction:
          'Anda adalah guru profesional dan penulis soal asesmen CBT SMP Negeri 2 Samigaluh yang menguasai Kurikulum Merdeka. Selalu hasilkan JSON array sesuai skema tanpa teks tambahan.',
        input: prompt,
        store: false,
        generation_config: {
          thinking_level: 'low',
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                topic: { type: 'string' },
                difficulty: { type: 'string' },
                text: { type: 'string' },
                options: {
                  type: 'array',
                  items: { type: 'string' },
                },
                correctIndex: { type: 'integer' },
                explanation: { type: 'string' },
              },
              required: ['topic', 'difficulty', 'text', 'options', 'correctIndex', 'explanation'],
            },
          },
        },
      });

      const rawText = interaction.output_text?.trim() ?? '[]';
      let parsedBatch: unknown;
      try {
        parsedBatch = JSON.parse(rawText);
      } catch {
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        parsedBatch = JSON.parse(cleaned);
      }

      if (Array.isArray(parsedBatch)) {
        for (const item of parsedBatch) {
          if (
            item &&
            typeof item.text === 'string' &&
            Array.isArray(item.options) &&
            item.options.length >= 4
          ) {
            const diffRaw = String(item.difficulty || 'sedang').toLowerCase();
            const safeDiff: DifficultyLevel =
              diffRaw === 'mudah' || diffRaw === 'sulit' ? diffRaw : 'sedang';
            const idx = Number(item.correctIndex);
            const safeIdx = Number.isInteger(idx) && idx >= 0 && idx <= 3 ? idx : 0;

            generatedAll.push({
              topic: String(item.topic || topic || 'Umum').trim(),
              difficulty: safeDiff,
              text: item.text.trim(),
              options: [
                String(item.options[0]).replace(/^[A-Da-d][.)]\s*/, '').trim(),
                String(item.options[1]).replace(/^[A-Da-d][.)]\s*/, '').trim(),
                String(item.options[2]).replace(/^[A-Da-d][.)]\s*/, '').trim(),
                String(item.options[3]).replace(/^[A-Da-d][.)]\s*/, '').trim(),
              ],
              correctIndex: safeIdx,
              explanation: String(item.explanation || 'Pelajari kembali konsep inti pada materi.').trim(),
            });
          }
        }
      }

      remaining -= batchCount;
    }

    let savedQuestions: Question[] = [];
    if (saveDirectly && subjectId) {
      savedQuestions = store.addQuestionsBulk(
        generatedAll.map((g) => ({
          subjectId: String(subjectId),
          topic: g.topic,
          grade: String(grade || 'VIII'),
          difficulty: g.difficulty,
          text: g.text,
          options: g.options,
          correctIndex: g.correctIndex,
          explanation: g.explanation,
          source: 'ai',
        }))
      );
    }

    res.json({
      count: generatedAll.length,
      questions: generatedAll,
      savedCount: savedQuestions.length,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Gagal membuat soal menggunakan AI.';
    console.error('AI generate error:', message);
    res.status(500).json({
      error: `Gagal menghasilkan soal AI: ${message}`,
    });
  }
});

// Attempts lifecycle
app.post('/api/attempts/start', (req, res) => {
  const { examId, studentName, studentNis, studentClass } = req.body ?? {};
  if (!examId || !studentName || !studentNis) {
    res.status(400).json({ error: 'Nama lengkap, Nomor Induk Siswa (NIS), dan paket ujian wajib diisi.' });
    return;
  }
  try {
    const attempt = store.startAttempt({
      examId: String(examId),
      studentName: String(studentName),
      studentNis: String(studentNis),
      studentClass: String(studentClass || '-'),
    });
    res.status(201).json(attempt);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Gagal memulai ujian.' });
  }
});

app.post('/api/attempts/:id/progress', (req, res) => {
  const updated = store.saveAttemptProgress(req.params.id, req.body ?? {});
  if (!updated) {
    res.status(404).json({ error: 'Sesi ujian tidak ditemukan.' });
    return;
  }
  res.json({
    ok: true,
    violationCount: updated.violations.length,
    status: updated.status,
  });
});

app.post('/api/attempts/:id/submit', (req, res) => {
  const submitted = store.submitAttempt(req.params.id, req.body ?? {});
  if (!submitted) {
    res.status(404).json({ error: 'Sesi ujian tidak ditemukan.' });
    return;
  }
  const review = store.getAttemptReview(submitted.id);
  res.json(review);
});

app.get('/api/attempts/:id/review', (req, res) => {
  const review = store.getAttemptReview(req.params.id);
  if (!review) {
    res.status(404).json({ error: 'Hasil ujian tidak ditemukan.' });
    return;
  }
  res.json(review);
});

app.get('/api/attempts/student/:nis', (req, res) => {
  const list = store.getAttemptsByNis(req.params.nis);
  res.json(list);
});

app.get('/api/attempts', (_req, res) => {
  res.json(store.getAllAttempts());
});

app.post('/api/attempts/:id/email-status', (req, res) => {
  const { status, error } = req.body ?? {};
  if (!['not_sent', 'queued', 'sent', 'failed'].includes(status)) {
    res.status(400).json({ error: 'Status email tidak valid.' });
    return;
  }
  const updated = store.markEmailRecap(req.params.id, status, error ?? null);
  if (!updated) {
    res.status(404).json({ error: 'Data hasil ujian tidak ditemukan.' });
    return;
  }
  res.json({ ok: true, status: updated.emailRecapStatus });
});

// Analytics & real-time SSE stream
app.get('/api/analytics', (_req, res) => {
  res.json(store.getAnalytics());
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const unsub = subscribeStoreEvents((event, payload) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  });

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    unsub();
  });
});

// Reports log & backup export
app.get('/api/reports/logs', (_req, res) => {
  res.json(store.getReportLogs());
});

app.post('/api/reports/log', (req, res) => {
  const body = req.body ?? {};
  if (!body.type || !body.title || !body.status) {
    res.status(400).json({ error: 'Data log laporan tidak lengkap.' });
    return;
  }
  if (body.type === 'drive_upload' && body.status === 'success' && body.externalId) {
    store.markDriveReport(body.attemptId, String(body.externalId));
  }
  const log = store.addReportLog({
    type: body.type === 'gmail_recap' ? 'gmail_recap' : 'drive_upload',
    target: String(body.target || ''),
    title: String(body.title),
    status: body.status === 'success' ? 'success' : 'failed',
    externalId: body.externalId ? String(body.externalId) : undefined,
    externalUrl: body.externalUrl ? String(body.externalUrl) : undefined,
    attemptId: body.attemptId ? String(body.attemptId) : undefined,
    studentName: body.studentName ? String(body.studentName) : undefined,
    studentNis: body.studentNis ? String(body.studentNis) : undefined,
    score: typeof body.score === 'number' ? body.score : undefined,
    errorMessage: body.errorMessage ? String(body.errorMessage) : undefined,
  });
  res.status(201).json(log);
});

app.get('/api/reports/backup', (_req, res) => {
  res.json(store.exportFullBackup());
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(path.resolve(process.cwd(), 'dist'));

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CBT Samigaluh server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
