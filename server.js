const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const preguntas = require('./preguntas');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static('public'));

// Aquí se guardan las salas (en la memoria del servidor)
const salas = {};

// Catálogo de juegos: el nombre debe ser igual al que aparece en el formulario
const juegos = {
  'Yo nunca': { tipo: 'respuesta', preguntas: preguntas.yoNunca },
  '¿Quién es más probable?': { tipo: 'votacion', preguntas: preguntas.masProbable }
};

function generarCodigo() {
  const letras = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let codigo = '';
  for (let i = 0; i < 4; i++) {
    codigo += letras[Math.floor(Math.random() * letras.length)];
  }
  return codigo;
}

// Desordena una lista (para que las preguntas no salgan siempre igual)
function mezclar(lista) {
  const copia = [...lista];
  for (let i = copia.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

function datosPregunta(sala) {
  return {
    texto: sala.preguntas[sala.indice],
    numero: sala.indice + 1,
    total: sala.preguntas.length,
    tipo: sala.tipo,
    candidatos: sala.candidatos
  };
}

// Cuántos jugadores ya respondieron
function datosConteo(sala) {
  const respondieron = sala.jugadores.filter(j => sala.respuestas[j]).length;
  return { respondieron: respondieron, total: sala.jugadores.length };
}

// Arma los resultados según el tipo de juego, incluyendo quién toma
function datosResultados(sala) {
  const sinResponder = sala.jugadores.filter(j => !sala.respuestas[j]);
  const base = {
    sinResponder: sinResponder,
    tragos: sala.tragos,
    sinAlcohol: sala.sinAlcohol
  };

  if (sala.tipo === 'votacion') {
    const votos = new Map();
    sala.candidatos.forEach(c => votos.set(c, 0));
    Object.values(sala.respuestas).forEach(v => {
      if (votos.has(v)) votos.set(v, votos.get(v) + 1);
    });
    const ranking = [...votos.entries()]
      .map(([nombre, cantidad]) => ({ nombre: nombre, votos: cantidad }))
      .sort((a, b) => b.votos - a.votos);
    const maximo = ranking.length > 0 ? ranking[0].votos : 0;
    const ganadores = maximo > 0
      ? ranking.filter(r => r.votos === maximo).map(r => r.nombre)
      : [];
    return {
      ...base,
      tipo: 'votacion',
      ranking: ranking,
      ganadores: ganadores,
      toman: sala.sinAlcohol ? [] : ganadores
    };
  }

  const hicieron = sala.jugadores.filter(j => sala.respuestas[j] === 'hice');
  return {
    ...base,
    tipo: 'respuesta',
    hicieron: hicieron,
    nunca: sala.jugadores.filter(j => sala.respuestas[j] === 'nunca'),
    toman: sala.sinAlcohol ? [] : hicieron
  };
}

// Manda la pregunta actual a toda la sala y reinicia las respuestas
function enviarPregunta(codigo, sala) {
  sala.respuestas = Object.create(null);
  sala.revelada = false;
  sala.candidatos = [...sala.jugadores];
  io.to(codigo).emit('pregunta', datosPregunta(sala));
  io.to(codigo).emit('conteo', datosConteo(sala));
}

function revelarResultados(codigo, sala) {
  sala.revelada = true;
  io.to(codigo).emit('resultados', datosResultados(sala));
}

// Crear una sala nueva
app.post('/api/salas', (req, res) => {
  const { sala, apodo, juego } = req.body;
  if (!sala || !apodo) {
    return res.status(400).json({ error: 'Faltan datos' });
  }

  // Cantidad de tragos: entre 1 y 3 (por defecto 1)
  const tragos = Math.min(3, Math.max(1, parseInt(req.body.tragos, 10) || 1));
  const sinAlcohol = req.body.sinAlcohol === true;

  let codigo = generarCodigo();
  while (salas[codigo]) {
    codigo = generarCodigo();
  }
  salas[codigo] = {
    nombre: sala,
    juego: juego,
    anfitrion: apodo,
    tragos: tragos,
    sinAlcohol: sinAlcohol,
    jugadores: [],
    estado: 'esperando',
    tipo: '',
    preguntas: [],
    indice: 0,
    candidatos: [],
    respuestas: Object.create(null),
    revelada: false
  };
  res.json({ codigo: codigo });
});

// Consultar los datos de una sala
app.get('/api/salas/:codigo', (req, res) => {
  const sala = salas[req.params.codigo.toUpperCase()];
  if (!sala) {
    return res.status(404).json({ error: 'Sala no encontrada' });
  }
  res.json({
    nombre: sala.nombre,
    juego: sala.juego,
    anfitrion: sala.anfitrion,
    tragos: sala.tragos,
    sinAlcohol: sala.sinAlcohol,
    jugadores: sala.jugadores
  });
});

// Página de la sala
app.get('/sala/:codigo', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sala.html'));
});

// Comunicación en vivo
io.on('connection', (socket) => {

  socket.on('unirse', (datos) => {
    const codigo = String(datos.codigo || '').toUpperCase();
    const apodo = String(datos.apodo || '').trim().slice(0, 20);
    const sala = salas[codigo];

    if (!sala) {
      socket.emit('error-sala', 'Sala no encontrada');
      return;
    }
    if (!apodo) {
      socket.emit('error-sala', 'Escribe un apodo');
      return;
    }
    const repetido = sala.jugadores.some(j => j.toLowerCase() === apodo.toLowerCase());
    if (repetido) {
      socket.emit('error-sala', 'Ese apodo ya está en uso en la sala');
      return;
    }

    socket.join(codigo);
    socket.data.codigo = codigo;
    socket.data.apodo = apodo;
    sala.jugadores.push(apodo);

    socket.emit('unido', { apodo: apodo });
    io.to(codigo).emit('jugadores', sala.jugadores);

    // Si el juego ya empezó, el que llega tarde ve la pregunta actual
    if (sala.estado === 'jugando') {
      socket.emit('pregunta', datosPregunta(sala));
      if (sala.revelada) {
        socket.emit('resultados', datosResultados(sala));
      } else {
        io.to(codigo).emit('conteo', datosConteo(sala));
      }
    }
  });

  // El anfitrión inicia el juego
  socket.on('iniciar', () => {
    const codigo = socket.data.codigo;
    const sala = salas[codigo];
    if (!sala || socket.data.apodo !== sala.anfitrion) return;

    const juego = juegos[sala.juego];
    if (!juego) {
      socket.emit('aviso', 'Ese juego todavía no está listo. ¡Pronto!');
      return;
    }
    if (juego.tipo === 'votacion' && sala.jugadores.length < 2) {
      socket.emit('aviso', 'Para este juego necesitan ser al menos 2 jugadores.');
      return;
    }

    sala.tipo = juego.tipo;
    sala.preguntas = mezclar(juego.preguntas).slice(0, 10);
    sala.indice = 0;
    sala.estado = 'jugando';
    enviarPregunta(codigo, sala);
  });

  // Un jugador responde o vota
  socket.on('responder', (opcion) => {
    const codigo = socket.data.codigo;
    const apodo = socket.data.apodo;
    const sala = salas[codigo];
    if (!sala || sala.estado !== 'jugando' || sala.revelada) return;
    if (typeof opcion !== 'string') return;

    if (sala.tipo === 'respuesta' && opcion !== 'hice' && opcion !== 'nunca') return;
    if (sala.tipo === 'votacion' && !sala.candidatos.includes(opcion)) return;

    sala.respuestas[apodo] = opcion;
    const conteo = datosConteo(sala);
    io.to(codigo).emit('conteo', conteo);

    // Si ya respondieron todos, se muestran los resultados solos
    if (conteo.respondieron >= conteo.total) {
      revelarResultados(codigo, sala);
    }
  });

  // El anfitrión muestra los resultados antes de tiempo
  socket.on('revelar', () => {
    const codigo = socket.data.codigo;
    const sala = salas[codigo];
    if (!sala || socket.data.apodo !== sala.anfitrion) return;
    if (sala.estado !== 'jugando' || sala.revelada) return;
    revelarResultados(codigo, sala);
  });

  // El anfitrión pasa a la siguiente pregunta
  socket.on('siguiente', () => {
    const codigo = socket.data.codigo;
    const sala = salas[codigo];
    if (!sala || socket.data.apodo !== sala.anfitrion) return;
    if (sala.estado !== 'jugando' || !sala.revelada) return;

    sala.indice++;
    if (sala.indice >= sala.preguntas.length) {
      sala.estado = 'esperando';
      io.to(codigo).emit('fin');
    } else {
      enviarPregunta(codigo, sala);
    }
  });

  socket.on('disconnect', () => {
    const codigo = socket.data.codigo;
    const apodo = socket.data.apodo;
    const sala = salas[codigo];
    if (!sala) return;
    sala.jugadores = sala.jugadores.filter(j => j !== apodo);
    io.to(codigo).emit('jugadores', sala.jugadores);
    if (sala.estado === 'jugando' && !sala.revelada) {
      io.to(codigo).emit('conteo', datosConteo(sala));
    }
  });
});

server.listen(PORT, () => {
  console.log(`Servidor listo en http://localhost:${PORT}`);
});
