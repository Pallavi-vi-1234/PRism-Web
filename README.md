# PRism – AI Code Review & Bug Detection

**An AI-powered code review platform combining deterministic static analysis, AI-assisted explanations, security checks, and GitHub pull request workflows.**

<p align="center">
  <a href="https://prism-web-nggd.onrender.com">
    <img src="https://img.shields.io/badge/Live_Demo-Visit_PRism-22c55e?style=for-the-badge" alt="Live Demo"/>
  </a>
  <a href="https://github.com/Pallavi-vi-1234/PRism-Web">
    <img src="https://img.shields.io/badge/GitHub-Source_Code-181717?style=for-the-badge&logo=github" alt="GitHub Repository"/>
  </a>
</p>

---

## Overview

PRism is a full-stack code review and bug detection platform designed to make software analysis more structured, understandable, and actionable.

It combines a Python Abstract Syntax Tree (AST)-based analysis engine with Google Gemini-powered explanations, GitHub integration, pull request analysis, and persistent review history.

Rather than relying entirely on AI-generated feedback, PRism uses deterministic static analysis to identify potential issues, while AI helps developers understand findings and explore possible improvements.

## Key Features

- **Static Code Analysis:** Python AST-based analysis for detecting potential bugs, insecure patterns, and code quality issues.
- **AI-Powered Explanations:** Gemini-powered explanations, remediation guidance, and suggested code improvements.
- **Security Rule Engine:** Detection of risky coding patterns, including SQL injection risks, hardcoded secrets, and unsafe execution patterns.
- **GitHub Integration:** Connect GitHub repositories and inspect pull requests.
- **Pull Request Analysis:** Analyze code changes and identify potential issues in pull request diffs.
- **Merge Readiness:** Evaluate review findings and provide merge-readiness assessments.
- **Review History:** Persist and revisit previous code review results.
- **Developer API:** API access for integrating supported review capabilities into external workflows.
- **Signed Webhooks:** Webhook support with signing and delivery tracking.
- **Organization Insights:** Review insights and analysis across development activity.

## Technology Stack

| Area | Technologies |
|---|---|
| Frontend | React 19, TypeScript |
| Build Tool | Vite |
| Styling | Tailwind CSS 4 |
| Backend | Node.js, Express 5 |
| Static Analysis | Python 3.11, AST |
| AI Integration | Google Gemini API |
| Database | PostgreSQL, SQLite |
| PostgreSQL Client | Node.js `pg` |
| Version Control Integration | GitHub App |
| Deployment | Docker, Render |
| Database Hosting | Supabase |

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
2. The Express backend processes the request.
3. The Python AST engine performs deterministic static analysis.
4. Findings are generated with severity and relevant code context.
5. Gemini can provide explanations and remediation suggestions.
6. Review results and related data are persisted in the configured database.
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

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` | Gemini API access |
| `DATABASE_URL` | PostgreSQL connection |
| `GITHUB_CLIENT_ID` | GitHub application client ID |
| `GITHUB_CLIENT_SECRET` | GitHub application client secret |
| `SESSION_SECRET` | Session security |
| `GITHUB_TOKEN_SECRET` | GitHub token encryption |
| `PRISM_WEBHOOK_SECRET_KEY` | Webhook signing secret |

Additional configuration options are documented in `.env.example`.

**Security:** Never commit `.env` files, API keys, database passwords, or other credentials to GitHub.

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

Run the configured lint checks, if available:

```bash
npm run lint
```

The automated tests cover areas including static analysis, review storage, PostgreSQL persistence, GitHub integration, pull request workflows, developer APIs, and production configuration.

## Deployment

PRism is deployed using Render with Supabase PostgreSQL for production persistence.

**Live Application:**  
https://prism-web-nggd.onrender.com

Deployment documentation:

- [Render + Supabase Deployment](DEPLOY_RENDER_SUPABASE.md)
- [Google Cloud Run Deployment](DEPLOY_CLOUD_RUN.md)

The application uses Docker-based deployment configuration.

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
