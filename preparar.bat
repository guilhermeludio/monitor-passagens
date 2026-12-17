@echo off
chcp 65001 >nul
title Preparar monitor de passagens
cd /d "%~dp0"
where git >nul 2>nul || (echo Git nao encontrado. Instale em https://git-scm.com e rode de novo. & pause & exit /b 1)
if exist workflow-monitor.yml (
  if not exist .github\workflows mkdir .github\workflows
  move /y workflow-monitor.yml .github\workflows\monitor.yml >nul
  echo Workflow colocado em .github\workflows\monitor.yml
)
if not exist .git (
  git init
  git branch -M main
  git remote add origin https://github.com/guilhermeludio/monitor-passagens.git
)
git add .
git commit -m "Monitor de passagens"
git push -u origin main
echo.
echo Pronto! Agora cadastre os Secrets no GitHub (veja o README).
pause
