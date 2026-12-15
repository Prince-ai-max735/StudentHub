const express = require("express");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const fs = require("fs");

const app = express();

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH ||
    path.join(__dirname, "StudentHub.db");

// MIDDLEWARE

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

// DATABASE

const dbDirectory = path.dirname(DB_PATH);

if (!fs.existsSync(dbDirectory)) {
    fs.mkdirSync(dbDirectory, { recursive: true });
}

const db = new sqlite3.Database(DB_PATH);

db.configure("busyTimeout", 5000);
db.run("PRAGMA foreign_keys = ON");

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) return reject(err);

            resolve({
                lastID: this.lastID,
                changes: this.changes
            });
        });
    });
}

function get(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) return reject(err);
            resolve(row);
        });
    });
}

function all(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) return reject(err);
            resolve(rows);
        });
    });
}

// CREATE TABLES

async function initializeDatabase() {

    await run(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            email TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await run(`
        CREATE TABLE IF NOT EXISTS assignments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            subject TEXT,
            description TEXT,
            due_date TEXT,
            completed INTEGER DEFAULT 0,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )
    `);

    await run(`
        CREATE TABLE IF NOT EXISTS timetable (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            subject TEXT NOT NULL,
            day TEXT NOT NULL,
            start_time TEXT,
            end_time TEXT,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )
    `);

    await run(`
        CREATE TABLE IF NOT EXISTS quiz_scores (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            quiz_name TEXT NOT NULL,
            score INTEGER NOT NULL,
            total INTEGER NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )
    `);

    await run(`
        CREATE TABLE IF NOT EXISTS student_points (
            user_id INTEGER PRIMARY KEY,
            points INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY (user_id) REFERENCES users(id)
            ON DELETE CASCADE
        )
    `);

    await run(`
    CREATE TABLE IF NOT EXISTS performance_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        subject TEXT NOT NULL,
        type TEXT NOT NULL,
        score REAL NOT NULL,
        total REAL NOT NULL,
        percentage REAL NOT NULL,
        date TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE CASCADE
    )
`);

    // Credit existing quiz results once.
    await run(`
        INSERT OR IGNORE INTO student_points (user_id, points)
        SELECT user_id, COALESCE(SUM(score * 10), 0)
        FROM quiz_scores
        GROUP BY user_id
    `);

    await run(`
        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
            ON DELETE CASCADE
        )
    `);

    console.log("StudentHub database tables ready.");
}

// AUTHENTICATION

function createToken() {
    return crypto.randomBytes(32).toString("hex");
}

async function authenticate(req, res, next) {

    const authHeader = req.headers.authorization || "";

    const token = authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : "";

    if (!token) {
        return res.status(401).json({
            success: false,
            message: "Please log in first."
        });
    }

    try {

        const user = await get(`
            SELECT users.id, users.name, users.email
            FROM sessions
            JOIN users ON users.id = sessions.user_id
            WHERE sessions.token = ?
        `, [token]);

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Please log in again."
            });
        }

        req.user = user;
        req.token = token;

        next();

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Authentication error."
        });
    }
}

// HOME PAGE

app.get("/", (req, res) => {
    res.sendFile(
        path.join(__dirname, "public", "index.html")
    );
});

// HEALTH CHECK

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        message: "StudentHub server is running."
    });
});

// REGISTER

app.post("/api/register", async (req, res) => {

    const { name, email, password } = req.body;
        if (!name || !email || !password) {
        return res.status(400).json({
            success: false,
            message: "Please fill in all fields."
        });
    }

    if (password.length < 6) {
        return res.status(400).json({
            success: false,
            message: "Password must be at least 6 characters."
        });
    }

    try {
        const hashedPassword = await bcrypt.hash(password, 10);

        const result = await run(`
            INSERT INTO users (name, email, password)
            VALUES (?, ?, ?)
        `, [
            name.trim(),
            email.trim().toLowerCase(),
            hashedPassword
        ]);

        res.json({
            success: true,
            message: "Account created successfully!",
            userId: result.lastID
        });

    } catch (error) {
        if (error.message.includes("UNIQUE")) {
            return res.status(400).json({
                success: false,
                message: "An account with that email already exists."
            });
        }

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not create account."
        });
    }

});

// LOGIN

app.post("/api/login", async (req, res) => {

    const { email, password } = req.body;

    if (!email || !password) {
        return res.status(400).json({
            success: false,
            message: "Email and password are required."
        });
    }

    try {
        const user = await get(
            "SELECT * FROM users WHERE email = ?",
            [email.trim().toLowerCase()]
        );

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password."
            });
        }

        const passwordCorrect = await bcrypt.compare(
            password,
            user.password
        );

        if (!passwordCorrect) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password."
            });
        }

        const token = createToken();

        await run(`
            INSERT INTO sessions (token, user_id)
            VALUES (?, ?)
        `, [token, user.id]);

        res.json({
            success: true,
            message: "Login successful!",
            token: token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email
            }
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Login failed."
        });
    }

});

// LOGOUT

app.post("/api/logout", authenticate, async (req, res) => {

    try {
        await run(
            "DELETE FROM sessions WHERE token = ?",
            [req.token]
        );

        res.json({
            success: true,
            message: "Logged out successfully."
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not log out."
        });
    }

});

// CURRENT USER

app.get("/api/me", authenticate, (req, res) => {

    res.json({
        success: true,
        user: req.user
    });

});

// DASHBOARD

app.get("/api/dashboard", authenticate, async (req, res) => {

    try {
        const userId = req.user.id;

        const stats = await get(`
            SELECT
            (
                SELECT COUNT(*)
                FROM assignments
                WHERE user_id = ?
                AND completed = 0
            ) AS pendingAssignments,

            (
                SELECT COUNT(*)
                FROM assignments
                WHERE user_id = ?
                AND completed = 1
            ) AS completedAssignments,

            (
                SELECT COUNT(*)
                FROM timetable
                WHERE user_id = ?
            ) AS timetableCount,

            (
                SELECT COUNT(*)
                FROM quiz_scores
                WHERE user_id = ?
            ) AS quizCount
        `, [userId, userId, userId, userId]);

        res.json({
            success: true,
            student: req.user,
            statistics: stats
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not load dashboard."
        });
    }

});

// ASSIGNMENTS

// GET ASSIGNMENTS

app.get("/api/assignments", authenticate, async (req, res) => {

    try {
        const assignments = await all(`
            SELECT *
            FROM assignments
            WHERE user_id = ?
            ORDER BY due_date ASC
        `, [req.user.id]);
                res.json({
            success: true,
            assignments: assignments
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not load assignments."
        });
    }
});

// ADD ASSIGNMENT

app.post("/api/assignments", authenticate, async (req, res) => {

    const { title, subject, description, due_date } = req.body;

    if (!title) {
        return res.status(400).json({
            success: false,
            message: "Assignment title is required."
        });
    }

    try {
        const result = await run(`
            INSERT INTO assignments
            (user_id, title, subject, description, due_date)
            VALUES (?, ?, ?, ?, ?)
        `, [
            req.user.id,
            title,
            subject || "",
            description || "",
            due_date || ""
        ]);

        res.json({
            success: true,
            message: "Assignment added!",
            assignmentId: result.lastID
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not add assignment."
        });
    }
});

// COMPLETE ASSIGNMENT

app.put("/api/assignments/:id/complete", authenticate, async (req, res) => {

    try {
        const result = await run(`
            UPDATE assignments
            SET completed = 1
            WHERE id = ?
            AND user_id = ?
        `, [req.params.id, req.user.id]);

        res.json({
            success: true,
            message: result.changes
                ? "Assignment completed!"
                : "Assignment not found."
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not update assignment."
        });
    }
});

// DELETE ASSIGNMENT

app.delete("/api/assignments/:id", authenticate, async (req, res) => {

    try {
        const result = await run(`
            DELETE FROM assignments
            WHERE id = ?
            AND user_id = ?
        `, [req.params.id, req.user.id]);

        res.json({
            success: true,
            message: result.changes
                ? "Assignment deleted."
                : "Assignment not found."
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not delete assignment."
        });
    }
});

// TIMETABLE

// GET TIMETABLE

app.get("/api/timetable", authenticate, async (req, res) => {

    try {
        const timetable = await all(`
            SELECT *
            FROM timetable
            WHERE user_id = ?
            ORDER BY day, start_time
        `, [req.user.id]);

        res.json({
            success: true,
            timetable: timetable
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not load timetable."
        });
    }
});

// ADD TIMETABLE

app.post("/api/timetable", authenticate, async (req, res) => {

    const { subject, day, start_time, end_time } = req.body;

    if (!subject || !day) {
        return res.status(400).json({
            success: false,
            message: "Subject and day are required."
        });
    }

    try {
        const result = await run(`
            INSERT INTO timetable
            (user_id, subject, day, start_time, end_time)
            VALUES (?, ?, ?, ?, ?)
        `, [
            req.user.id,
            subject,
            day,
            start_time || "",
            end_time || ""
        ]);

        res.json({
            success: true,
            message: "Timetable updated!",
            timetableId: result.lastID
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not add timetable entry."
        });
    }
});

// QUIZ SCORES

// SAVE QUIZ SCORE AND AWARD POINTS
// Each correct answer earns 10 points.

app.post("/api/quiz-scores", authenticate, async (req, res) => {

    const { quiz_name, score, total } = req.body;
    const numericScore = Number(score);
    const numericTotal = Number(total);

    if (
        typeof quiz_name !== "string" ||
        !quiz_name.trim() ||
        !Number.isInteger(numericScore) ||
        !Number.isInteger(numericTotal) ||
        numericTotal <= 0 ||
        numericScore < 0 ||
        numericScore > numericTotal
    ) {
        return res.status(400).json({
            success: false,
            message: "Quiz information is incomplete or invalid."
        });
    }

    const userId = req.user.id;
    const earnedPoints = numericScore * 10;

    try {
        await run("BEGIN IMMEDIATE TRANSACTION");

        const result = await run(`
            INSERT INTO quiz_scores
            (user_id, quiz_name, score, total)
            VALUES (?, ?, ?, ?)
        `, [userId, quiz_name.trim(), numericScore, numericTotal]);

        await run(`
            INSERT INTO student_points (user_id, points)
            VALUES (?, ?)
            ON CONFLICT(user_id)
            DO UPDATE SET points = points + excluded.points
        `, [userId, earnedPoints]);

        const pointRow = await get(
            "SELECT points FROM student_points WHERE user_id = ?",
            [userId]
        );

        await run("COMMIT");

        res.json({
            success: true,
            message: "Quiz score saved!",
            scoreId: result.lastID,
            earnedPoints,
            totalPoints: pointRow ? pointRow.points : 0
        });

    } catch (error) {
        try {
            await run("ROLLBACK");
        } catch (rollbackError) {
            console.error("Quiz transaction rollback failed:", rollbackError);
        }

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not save quiz score and points."
        });
    }
});

// GET QUIZ SCORES

app.get("/api/quiz-scores", authenticate, async (req, res) => {

    try {
        const scores = await all(`
            SELECT *
            FROM quiz_scores
            WHERE user_id = ?
            ORDER BY created_at DESC
        `, [req.user.id]);

        res.json({
            success: true,
            scores: scores
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not load quiz scores."
        });
    }
});
// STUDENT POINTS

app.get("/api/points", authenticate, async (req, res) => {

    try {
        const row = await get(
            "SELECT points FROM student_points WHERE user_id = ?",
            [req.user.id]
        );

        res.json({
            success: true,
            points: row ? row.points : 0
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not load student points."
        });
    }
});

// STUDENT PERFORMANCE

app.get("/api/performance", authenticate, async (req, res) => {

    const userId = req.user.id;

    try {
        const data = await get(`
            SELECT
                (SELECT COUNT(*) FROM quiz_scores
                 WHERE user_id = ?) AS totalQuizzes,

                (SELECT COALESCE(SUM(score), 0) FROM quiz_scores
                 WHERE user_id = ?) AS correctAnswers,

                (SELECT COALESCE(SUM(total), 0) FROM quiz_scores
                 WHERE user_id = ?) AS totalQuestions,

                (SELECT COUNT(*) FROM assignments
                 WHERE user_id = ?) AS totalAssignments,

                (SELECT COUNT(*) FROM assignments
                 WHERE user_id = ? AND completed = 1) AS completedAssignments,

                (SELECT points FROM student_points
                 WHERE user_id = ?) AS totalPoints
        `, [
            userId,
            userId,
            userId,
            userId,
            userId,
            userId
        ]);

        const accuracy = data.totalQuestions > 0
            ? Math.round(
                (data.correctAnswers / data.totalQuestions) * 100
            )
            : 0;

        const assignmentCompletion = data.totalAssignments > 0
            ? Math.round(
                (data.completedAssignments / data.totalAssignments) * 100
            )
            : 0;

        res.json({
            success: true,
            totalQuizzes: data.totalQuizzes,
            correctAnswers: data.correctAnswers,
            totalQuestions: data.totalQuestions,
            totalAssignments: data.totalAssignments,
            completedAssignments: data.completedAssignments,
            pendingAssignments:
                data.totalAssignments - data.completedAssignments,
            totalPoints: data.totalPoints || 0,
            accuracy,
            assignmentCompletion
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not load student performance."
        });
    }
});

// START SERVER
// INDIVIDUAL STUDENT PERFORMANCE RESULTS

// GET PERFORMANCE RESULTS
app.get("/api/performance-results", authenticate, async (req, res) => {
    try {
        const results = await all(`
            SELECT *
            FROM performance_results
            WHERE user_id = ?
            ORDER BY date DESC, id DESC
        `, [req.user.id]);

        res.json({
            success: true,
            results
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not load performance results."
        });
    }
});


// SAVE PERFORMANCE RESULT
app.post("/api/performance-results", authenticate, async (req, res) => {
    const { subject, type, score, total, date } = req.body;

    const numericScore = Number(score);
    const numericTotal = Number(total);

    if (
        typeof subject !== "string" || !subject.trim() ||
        typeof type !== "string" || !type.trim() ||
        !date ||
        !Number.isFinite(numericScore) ||
        !Number.isFinite(numericTotal) ||
        numericTotal <= 0 ||
        numericScore < 0 ||
        numericScore > numericTotal
    ) {
        return res.status(400).json({
            success: false,
            message: "Please enter valid assessment information."
        });
    }

    try {
        const percentage = (numericScore / numericTotal) * 100;

        const result = await run(`
            INSERT INTO performance_results
            (user_id, subject, type, score, total, percentage, date)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
            req.user.id,
            subject.trim(),
            type.trim(),
            numericScore,
            numericTotal,
            percentage,
            date
        ]);

        res.json({
            success: true,
            message: "Performance result saved!",
            id: result.lastID,
            percentage
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not save performance result."
        });
    }
});


// DELETE PERFORMANCE RESULT
app.delete("/api/performance-results/:id", authenticate, async (req, res) => {
    try {
        const result = await run(`
            DELETE FROM performance_results
            WHERE id = ? AND user_id = ?
        `, [req.params.id, req.user.id]);

        res.json({
            success: true,
            message: result.changes
                ? "Performance result deleted."
                : "Result not found."
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Could not delete performance result."
        });
    }
});

async function startServer() {

    try {
        await initializeDatabase();

        app.listen(PORT, () => {
            console.log("================================");
            console.log("STUDENTHUB SERVER");
            console.log("================================");
            console.log(`Server: http://localhost:${PORT}`);
            console.log(`Database: ${DB_PATH}`);
            console.log("Status: ONLINE");
            console.log("================================");
        });

    } catch (error) {
        console.error("Could not start StudentHub:", error);
        process.exit(1);
    }
}

startServer();