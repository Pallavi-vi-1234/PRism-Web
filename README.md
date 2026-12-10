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

PRism is a full-stack code review and bug detection platform designed to help developers identify potential bugs, security vulnerabilities, and code quality issues.

It combines a Python Abstract Syntax Tree (AST) analysis engine with Google Gemini-powered explanations and GitHub integration.

Instead of relying entirely on AI-generated feedback, PRism uses deterministic static analysis to identify suspicious code patterns. AI-assisted explanations then help developers understand findings and explore possible fixes.

The platform also supports pull request analysis, merge readiness assessments, persistent review history, developer APIs, and signed webhooks.

## Key Features

### 1. Static Code Analysis
- Python AST-based code analysis.
- Detection of potential bugs and insecure coding patterns.
- Severity-based findings.
- Code context and actionable analysis results.

### 2. AI-Powered Explanations
- Google Gemini integration.
- Natural-language explanations of code findings.
- Remediation guidance.
- Suggested code improvements.

### 3. Security Rule Engine
- Detection of potentially unsafe coding patterns.
- SQL injection risk identification.
- Hardcoded secret detection.
- Risky execution and subprocess patterns.

### 4. GitHub Integration
- GitHub App integration.
- Repository and pull request workflows.
- Pull request differential analysis.
- Review results linked to GitHub activity.

### 5. Pull Request Review
- Analyze changes in pull requests.
- Identify potential issues in code differences.
- Generate structured review summaries.
- Assess pull request merge readiness.

### 6. Review History and Insights
- Persistent review records.
- Review findings and linked AI explanations.
- Historical review information.
- Developer and organization insights.

### 7. Developer API and Webhooks
- Developer API key management.
- API access for supported review workflows.
- Signed outbound webhooks.
- Webhook delivery tracking.

## Technology Stack

| Category | Technologies |
|---|---|
| Frontend | React 19, TypeScript |
| Build Tool | Vite |
| Styling | Tailwind CSS 4 |
| Backend | Node.js, Express 5 |
| Static Analysis | Python 3.11, AST |
| AI Integration | Google Gemini API |
| Database | PostgreSQL, SQLite |
| Database Client | Node.js `pg` |
| Version Control Integration | GitHub App |
| Deployment | Docker, Render |
| Database Hosting | Supabase |

## System Architecture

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

### How It Works

1. A developer submits code or connects a GitHub repository.
2. The Express backend processes the incoming request.
3. The Python AST engine performs deterministic static analysis.
4. Findings are generated with severity and relevant code context.
5. Gemini can provide explanations and remediation suggestions.
6. Review data and related information are persisted in the configured database.
7. Developers can inspect findings, review history, and pull request readiness.

## Database and Persistence

PRism supports two database configurations:

| Database | Purpose |
|---|---|
| SQLite | Local development |
| PostgreSQL | Production persistence |

For production, PRism uses Supabase PostgreSQL through the `DATABASE_URL` environment variable.

The PostgreSQL implementation includes database schema migrations and persistent storage for supported application data, including reviews, findings, GitHub integration, API keys, and webhook information.

Sensitive database credentials are configured through environment variables.

## Project Structure

```text
PRism-Web/
│
├── backend/                 # Python analysis engine
│
├── public/                  # Static assets
│   └── assets/
│
├── server/                  # Backend services and integrations
│
├── src/                     # React frontend
│
├── server.ts                # Express server entry point
│
├── Dockerfile               # Container configuration
├── render.yaml              # Render deployment configuration
├── package.json             # Dependencies and scripts
├── .env.example             # Environment variable template
├── .gitignore
│
├── DEPLOY_RENDER_SUPABASE.md
└── DEPLOY_CLOUD_RUN.md
```

## Getting Started

### Prerequisites

Make sure you have the following installed:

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

Configure the credentials required for the integrations you want to use:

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

**Security:** Never commit your `.env` file, API keys, database passwords, private keys, or other credentials to GitHub.

### 4. Run the Development Server

```bash
npm run dev
```

### 5. Build for Production

```bash
npm run build
```

## Testing

Run the automated tests:

```bash
npm run test
```

Run the project's configured lint checks:

```bash
npm run lint
```

The test suite covers application functionality such as static analysis, review storage, PostgreSQL persistence, GitHub integration, pull request workflows, developer APIs, and production configuration.

## Deployment

PRism is deployed using Render, with Supabase PostgreSQL for production persistence.

**Live Application:**  
https://prism-web-nggd.onrender.com

Deployment documentation:

- [Render + Supabase Deployment](DEPLOY_RENDER_SUPABASE.md)
- [Google Cloud Run Deployment](DEPLOY_CLOUD_RUN.md)

The application uses Docker-based deployment configuration.

## Security Considerations

PRism follows security-conscious configuration practices:

- Server-side handling of API credentials.
- Environment-based secret management.
- GitHub App integration with configured permissions.
- Separate webhook signing secrets.
- Database credentials kept outside source control.
- Dedicated configuration for session and token security.

## Future Enhancements

- Expand static analysis support for additional programming languages.
- Introduce more security and code quality rules.
- Improve review prioritization.
- Extend developer tool integrations.
- Enhance review insights and reporting.

## Author

**Pallavi Mali**

B.E. – Artificial Intelligence and Machine Learning

- **GitHub:** [Pallavi-vi-1234](https://github.com/Pallavi-vi-1234)
- **LinkedIn:** [M. Pallavi](https://www.linkedin.com/in/m-pallavi-310469310/)

---

<p align="center">
  <strong>PRism – Making code reviews smarter with static analysis and AI.</strong>
</p>
