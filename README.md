# PRism – AI Code Review & Bug Detection

**An AI-powered code review platform that combines deterministic static analysis with AI-assisted explanations to help developers identify bugs, security risks, and pull request issues.**

[![Live Demo](https://img.shields.io/badge/Live-Demo-22c55e?style=for-the-badge)](https://prism-web-nggd.onrender.com)
[![GitHub](https://img.shields.io/badge/GitHub-Repository-181717?style=for-the-badge&logo=github)](https://github.com/Pallavi-vi-1234/PRism-Web)

---

## Overview

PRism is a full-stack code review and bug detection platform designed to make code analysis more structured, understandable, and actionable.

It combines a Python AST-based analysis engine with Gemini-powered explanations, GitHub integration, pull request analysis, and persistent review history.

Rather than relying only on AI-generated feedback, PRism uses deterministic analysis to identify code patterns and security issues, while AI helps explain findings and suggest improvements.

## Key Features

- **Static Code Analysis:** Python AST-based analysis for detecting potential bugs, insecure patterns, and code quality issues.
- **AI-Powered Explanations:** Gemini-powered explanations, remediation guidance, and suggested code improvements.
- **Security Rule Engine:** Detection of risky coding patterns, including SQL injection risks, hardcoded secrets, and unsafe execution patterns.
- **GitHub Integration:** Connect GitHub repositories and inspect pull requests.
- **Pull Request Analysis:** Review code changes and identify potential issues in pull request diffs.
- **Merge Readiness:** Evaluate pull request findings and provide merge-readiness assessments.
- **Review History:** Persist and revisit code review results.
- **Developer API:** API access for integrating supported review capabilities into external workflows.
- **Signed Webhooks:** Webhook support with signing and delivery tracking.
- **Organization Insights:** Review insights and analysis across development activity.

## Technology Stack

| Area | Technologies |
|---|---|
| Frontend | React 19, TypeScript, Vite |
| Styling | Tailwind CSS 4 |
| Backend | Node.js, Express 5 |
| Static Analysis | Python 3.11, AST |
| AI | Google Gemini API |
| Database | PostgreSQL, SQLite |
| PostgreSQL Client | `pg` |
| Integrations | GitHub App |
| Deployment | Docker, Render, Supabase |

## Architecture

```text
                    DEVELOPER
                        |
                        v
             React + TypeScript Frontend
                        |
                        v
                 Express Backend
                        |
          +-------------+-------------+
          |             |             |
          v             v             v
      Python AST     Gemini AI     GitHub App
      Analysis       Explanations  Integration
          |             |             |
          +-------------+-------------+
                        |
                        v
                Review Processing
                        |
                        v
              PostgreSQL / SQLite
                        |
                        v
             Review Results & Insights
                        |
                        v
                  Frontend UI
```

### How PRism Works

1. A developer submits code or connects a GitHub repository.
2. The backend processes the request.
3. The Python AST engine performs deterministic static analysis.
4. Findings are returned with severity and relevant code context.
5. Gemini can provide explanations and remediation suggestions.
6. Review results and related data are persisted.
7. Developers can inspect findings, review history, and pull request readiness.

## Database and Persistence

PRism supports two persistence modes:

- **SQLite:** Local development and lightweight storage.
- **PostgreSQL:** Production persistence using Supabase PostgreSQL.

When `DATABASE_URL` is configured, the application uses PostgreSQL and runs database schema migrations during startup.

Sensitive configuration is supplied through environment variables rather than committed to source control.

## Getting Started

### Prerequisites

- Node.js
- Python 3.11
- npm
- Git

### 1. Clone the Repository

```bash
git clone https://github.com/Pallavi-vi-1234/PRism-Web.git
cd PRism-Web
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create a local `.env` file using `.env.example` as a reference.

Configure the credentials required for the services you want to use, such as:

- `GEMINI_API_KEY`
- `DATABASE_URL`
- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`
- `SESSION_SECRET`
- `GITHUB_TOKEN_SECRET`
- `PRISM_WEBHOOK_SECRET_KEY`

Do not commit `.env` files or expose API keys, database credentials, or private secrets.

### 4. Start the Development Server

```bash
npm run dev
```

### 5. Build for Production

```bash
npm run build
```

## Testing

Run the automated test suite:

```bash
npm run test
```

The project also includes configured checks for TypeScript and code quality. Run the relevant scripts defined in `package.json`.

The test suite includes coverage for static analysis, review storage, PostgreSQL persistence, GitHub integration, pull request workflows, developer APIs, and production configuration.

## Deployment

PRism includes deployment documentation for:

- [Render + Supabase Deployment](DEPLOY_RENDER_SUPABASE.md)
- [Google Cloud Run Deployment](DEPLOY_CLOUD_RUN.md)

The production setup uses Docker-based deployment and supports PostgreSQL persistence through Supabase.

**Live Application:** [https://prism-web-nggd.onrender.com](https://prism-web-nggd.onrender.com)

## Security

Security is an important part of PRism's design.

- API credentials are handled through server-side environment variables.
- Gemini credentials are not intended to be exposed through frontend variables.
- GitHub integration uses a GitHub App.
- Webhook signing secrets are handled separately.
- Database credentials and private keys must never be committed to the repository.

## Project Structure

```text
PRism-Web/
│
├── backend/                 # Python static analysis engine
├── public/                  # Public assets
├── server/                  # Backend services and integrations
├── src/                     # React frontend and application logic
│
├── server.ts                # Express application entry point
├── Dockerfile               # Docker configuration
├── render.yaml              # Render deployment configuration
├── .env.example             # Environment variable template
├── package.json             # Dependencies and scripts
│
├── DEPLOY_RENDER_SUPABASE.md
└── DEPLOY_CLOUD_RUN.md
```

## Future Improvements

- Expand supported programming languages.
- Add more static analysis and security rules.
- Improve review prioritization and developer workflows.
- Extend integrations with development tools.
- Enhance review insights and reporting.

## Author

**Pallavi Mali**

B.E. – Artificial Intelligence and Machine Learning

- **GitHub:** [@Pallavi-vi-1234](https://github.com/Pallavi-vi-1234)
- **LinkedIn:** [M. Pallavi](https://www.linkedin.com/in/m-pallavi-310469310/)

---

<p align="center">
  <strong>PRism – Bringing static analysis, AI explanations, and developer workflows together.</strong>
</p>
