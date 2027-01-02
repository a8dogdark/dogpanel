/**
 * Página de bienvenida oficial que recibe cada dominio nuevo en public_html/index.html.
 * El contenido se publica tal cual: no se le interpola nada.
 */
export const WELCOME_HTML = `<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="robots" content="noindex, nofollow">
    <meta name="theme-color" content="#f5f7fb">

    <title>Sitio web listo para comenzar | DOGDARK Hosting</title>
    <meta name="description" content="Tu espacio de alojamiento DOGDARK está preparado para publicar tu sitio web.">

    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">

    <style>
        :root {
            --primary: #2563eb;
            --primary-dark: #1d4ed8;
            --text: #172033;
            --muted: #697586;
            --background: #f5f7fb;
            --border: #e8edf4;
        }

        * {
            box-sizing: border-box;
        }

        body {
            margin: 0;
            min-height: 100vh;
            background:
                radial-gradient(circle at 50% 0%, #e6efff 0, transparent 440px),
                var(--background);
            color: var(--text);
            font-family: 'DM Sans', sans-serif;
            display: flex;
            flex-direction: column;
        }

        header {
            height: 82px;
            display: flex;
            align-items: center;
            border-bottom: 1px solid rgba(226, 232, 240, 0.8);
            background: rgba(255, 255, 255, 0.78);
        }

        .container {
            width: min(1080px, calc(100% - 40px));
            margin: auto;
        }

        .header-content {
            display: flex;
            align-items: center;
            justify-content: space-between;
        }

        .logo {
            display: flex;
            align-items: center;
            gap: 11px;
            font-size: 21px;
            font-weight: 800;
            letter-spacing: 1px;
            color: #172033;
        }

        .logo-icon {
            width: 37px;
            height: 37px;
            display: grid;
            place-items: center;
            border-radius: 10px;
            color: white;
            background: linear-gradient(135deg, #3b82f6, #1d4ed8);
            font-size: 19px;
            box-shadow: 0 4px 12px rgba(37, 99, 235, 0.2);
        }

        .logo span:last-child {
            color: var(--primary);
        }

        .header-label {
            color: #718096;
            font-size: 12px;
            font-weight: 600;
            letter-spacing: 1.1px;
            text-transform: uppercase;
        }

        main {
            flex: 1;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 65px 20px 80px;
        }

        .welcome-card {
            width: 100%;
            max-width: 780px;
            padding: 58px 65px 52px;
            border: 1px solid rgba(226, 232, 240, 0.9);
            border-radius: 20px;
            background: #ffffff;
            box-shadow:
                0 20px 60px rgba(31, 54, 88, 0.07),
                0 2px 8px rgba(31, 54, 88, 0.025);
            text-align: center;
        }

        .status {
            display: inline-flex;
            align-items: center;
            gap: 9px;
            padding: 9px 15px;
            border-radius: 30px;
            background: #ecfdf3;
            color: #16834a;
            font-size: 12px;
            font-weight: 700;
            letter-spacing: 0.4px;
        }

        .status-dot {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background: #22c55e;
            box-shadow: 0 0 0 4px rgba(34, 197, 94, 0.12);
        }

        .illustration {
            width: 112px;
            height: 112px;
            margin: 34px auto 27px;
            display: grid;
            place-items: center;
            border-radius: 30px;
            background: linear-gradient(145deg, #eff6ff, #dbeafe);
            color: var(--primary);
        }

        .illustration svg {
            width: 57px;
            height: 57px;
        }

        h1 {
            margin: 0;
            color: #172033;
            font-size: clamp(29px, 5vw, 39px);
            line-height: 1.2;
            font-weight: 800;
            letter-spacing: -1.4px;
        }

        .subtitle {
            max-width: 510px;
            margin: 18px auto 0;
            color: var(--muted);
            font-size: 15px;
            line-height: 1.9;
        }

        .divider {
            height: 1px;
            margin: 40px 0 34px;
            background: var(--border);
        }

        .steps-heading {
            margin: 0 0 25px;
            color: #26344b;
            font-size: 14px;
            font-weight: 700;
        }

        .steps {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 22px;
            text-align: center;
        }

        .step-number {
            width: 38px;
            height: 38px;
            margin: 0 auto 13px;
            display: grid;
            place-items: center;
            border: 1px solid #dbeafe;
            border-radius: 12px;
            background: #eff6ff;
            color: var(--primary);
            font-size: 14px;
            font-weight: 800;
        }

        .step h2 {
            margin: 0 0 8px;
            font-size: 13px;
            font-weight: 700;
            color: #26344b;
        }

        .step p {
            margin: 0;
            color: #8290a3;
            font-size: 12px;
            line-height: 1.7;
        }

        .bottom-note {
            margin: 37px 0 0;
            padding: 15px;
            border-radius: 10px;
            background: #f8fafc;
            color: #718096;
            font-size: 12px;
            line-height: 1.7;
        }

        footer {
            padding: 24px 20px;
            border-top: 1px solid #e8edf4;
            background: rgba(255, 255, 255, 0.65);
            text-align: center;
        }

        footer p {
            margin: 0;
            color: #8793a4;
            font-size: 12px;
        }

        footer strong {
            color: #536176;
            font-weight: 700;
        }

        @media (max-width: 650px) {
            header {
                height: 70px;
            }

            .header-label {
                font-size: 10px;
            }

            main {
                padding: 35px 15px 45px;
            }

            .welcome-card {
                padding: 38px 23px 30px;
                border-radius: 16px;
            }

            .illustration {
                width: 94px;
                height: 94px;
                margin-top: 27px;
            }

            .steps {
                grid-template-columns: 1fr;
                gap: 25px;
            }

            .step {
                display: grid;
                grid-template-columns: 42px 1fr;
                column-gap: 13px;
                text-align: left;
                align-items: start;
            }

            .step-number {
                grid-row: span 2;
                margin: 0;
            }

            .step h2 {
                margin: 2px 0 5px;
            }

            .step p {
                font-size: 12px;
            }

            .divider {
                margin: 30px 0;
            }

            .bottom-note {
                margin-top: 28px;
            }
        }
    </style>
</head>

<body>

    <header>
        <div class="container header-content">
            <a href="#" class="logo" aria-label="DOGDARK Hosting">
                <span class="logo-icon">D</span>
                <span>DOG<span>DARK</span></span>
            </a>

            <div class="header-label">Web Hosting</div>
        </div>
    </header>

    <main>
        <section class="welcome-card">

            <div class="status">
                <span class="status-dot"></span>
                ESPACIO DISPONIBLE
            </div>

            <div class="illustration">
                <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <rect x="8" y="12" width="48" height="37" rx="5" stroke="currentColor" stroke-width="2.5"/>
                    <path d="M8 22H56" stroke="currentColor" stroke-width="2.5"/>
                    <circle cx="15" cy="17" r="1.5" fill="currentColor"/>
                    <circle cx="21" cy="17" r="1.5" fill="currentColor"/>
                    <path d="M25 34L19 39L25 44M39 34L45 39L39 44M35 32L29 46" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
                    <path d="M24 55H40" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
                    <path d="M32 49V55" stroke="currentColor" stroke-width="2.5"/>
                </svg>
            </div>

            <h1>¡Tu sitio está listo para comenzar!</h1>

            <p class="subtitle">
                Este espacio de alojamiento ya está preparado para recibir tu sitio web.
                Ahora puedes comenzar a construir tu presencia en Internet y publicar tu proyecto.
            </p>

            <div class="divider"></div>

            <h2 class="steps-heading">¿Qué sigue ahora?</h2>

            <div class="steps">

                <article class="step">
                    <div class="step-number">01</div>
                    <h2>Prepara tu sitio</h2>
                    <p>Diseña tu página web y organiza el contenido de tu proyecto.</p>
                </article>

                <article class="step">
                    <div class="step-number">02</div>
                    <h2>Sube tus archivos</h2>
                    <p>Publica los archivos de tu sitio en el espacio de alojamiento.</p>
                </article>

                <article class="step">
                    <div class="step-number">03</div>
                    <h2>¡Publica tu web!</h2>
                    <p>Cuando esté todo listo, tu sitio estará disponible para tus visitantes.</p>
                </article>

            </div>

            <div class="bottom-note">
                Si eres el propietario de este dominio, puedes comenzar a configurar y publicar tu sitio web cuando quieras.
            </div>

        </section>
    </main>

    <footer>
        <p>Servicio de alojamiento proporcionado por <strong>DOGDARK Hosting</strong></p>
        <p style="margin-top: 8px;">© 2027 DOGDARK. Todos los derechos reservados.</p>
    </footer>

</body>
</html>
`;
