const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const cors = require('cors');
const bodyParser = require('body-parser');

// Initialize Express app
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Database setup
const dbPath = process.env.DB_PATH || path.join(__dirname, 'queue.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('Error opening database:', err);
  } else {
    console.log('Connected to SQLite database at:', dbPath);
    initializeDatabase();
  }
});

// Initialize database tables
function initializeDatabase() {
  db.serialize(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        position INTEGER NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS break_list (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        original_position INTEGER NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    console.log('Database tables initialized');
  });
}

// WebSocket connections storage
const clients = new Set();

// Helper function to get current queue state
function getQueueState(callback) {
  db.all('SELECT * FROM queue ORDER BY position ASC', (err, queueRows) => {
    if (err) {
      callback({ error: err.message });
      return;
    }

    db.all('SELECT * FROM break_list', (err, breakRows) => {
      if (err) {
        callback({ error: err.message });
        return;
      }

      const queue = queueRows || [];
      const breakList = breakRows || [];

      // Calculate wait times (2 minutes per position)
      const queueWithWaitTime = queue.map((user, index) => ({
        ...user,
        currentPosition: index + 1,
        estimatedWaitMinutes: index * 2
      }));

      callback({
        queue: queueWithWaitTime,
        breakList: breakList,
        timestamp: new Date().toISOString()
      });
    });
  });
}

// Helper function to broadcast updates to all WebSocket clients
function broadcastUpdate() {
  getQueueState((state) => {
    const message = JSON.stringify({
      type: 'stateUpdate',
      data: state
    });

    clients.forEach(client => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    });
  });
}

// WebSocket connection handling
wss.on('connection', (ws) => {
  console.log('New WebSocket client connected');
  clients.add(ws);

  // Send initial state
  getQueueState((state) => {
    ws.send(JSON.stringify({
      type: 'stateUpdate',
      data: state
    }));
  });

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      console.log('Received message:', data.action);
      // Messages are handled by REST API, WebSocket is mainly for broadcasting
    } catch (err) {
      console.error('Error parsing WebSocket message:', err);
    }
  });

  ws.on('close', () => {
    console.log('WebSocket client disconnected');
    clients.delete(ws);
  });

  ws.on('error', (err) => {
    console.error('WebSocket error:', err);
  });
});

// ==================== API ENDPOINTS ====================

// 1. ADD ENTRY
app.post('/api/queue/add', (req, res) => {
  const { username } = req.body;

  if (!username || typeof username !== 'string' || username.trim() === '') {
    return res.status(400).json({ error: 'Username is required and must be a non-empty string' });
  }

  const trimmedUsername = username.trim();

  // Get current queue length to set position
  db.get('SELECT COUNT(*) as count FROM queue', (err, row) => {
    if (err) {
      return res.status(500).json({ error: err.message });
    }

    const newPosition = (row?.count || 0) + 1;

    db.run(
      'INSERT INTO queue (username, position) VALUES (?, ?)',
      [trimmedUsername, newPosition],
      function(err) {
        if (err) {
          if (err.message.includes('UNIQUE')) {
            return res.status(409).json({ error: 'Username already exists in queue' });
          }
          return res.status(500).json({ error: err.message });
        }

        getQueueState((state) => {
          broadcastUpdate();
          res.status(201).json({
            message: 'User added to queue',
            data: state
          });
        });
      }
    );
  });
});

// 2. CHECK-OFF ENTRY (move to end of queue)
app.post('/api/queue/checkout', (req, res) => {
  const { username } = req.body;

  if (!username || typeof username !== 'string') {
    return res.status(400).json({ error: 'Username is required' });
  }

  db.serialize(() => {
    // Get the user's current position
    db.get('SELECT id, position FROM queue WHERE username = ?', [username], (err, user) => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }

      if (!user) {
        return res.status(404).json({ error: 'User not found in queue' });
      }

      const oldPosition = user.position;

      // Get new count and assign new position (end of queue)
      db.get('SELECT COUNT(*) as count FROM queue', (err, row) => {
        if (err) {
          return res.status(500).json({ error: err.message });
        }

        const newPosition = row?.count || 1;

        // Update the user's position
        db.run(
          'UPDATE queue SET position = ? WHERE username = ?',
          [newPosition, username],
          function(err) {
            if (err) {
              return res.status(500).json({ error: err.message });
            }

            // Shift positions of users between old and new position
            if (oldPosition < newPosition) {
              db.run(
                'UPDATE queue SET position = position - 1 WHERE position > ? AND position < ?',
                [oldPosition, newPosition],
                function(err) {
                  if (err) {
                    return res.status(500).json({ error: err.message });
                  }

                  getQueueState((state) => {
                    broadcastUpdate();
                    res.json({
                      message: 'User checked off and moved to end of queue',
                      data: state
                    });
                  });
                }
              );
            } else {
              getQueueState((state) => {
                broadcastUpdate();
                res.json({
                  message: 'User checked off and moved to end of queue',
                  data: state
                });
              });
            }
          }
        );
      });
    });
  });
});

// 3. GO ON BREAK
app.post('/api/queue/break', (req, res) => {
  const { username } = req.body;

  if (!username || typeof username !== 'string') {
    return res.status(400).json({ error: 'Username is required' });
  }

  db.serialize(() => {
    // Get user's current position
    db.get('SELECT id, position FROM queue WHERE username = ?', [username], (err, user) => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }

      if (!user) {
        return res.status(404).json({ error: 'User not found in queue' });
      }

      const currentPosition = user.position;

      // Move user to break list
      db.run(
        'INSERT INTO break_list (username, original_position) VALUES (?, ?)',
        [username, currentPosition],
        function(err) {
          if (err) {
            return res.status(500).json({ error: err.message });
          }

          // Remove from main queue
          db.run('DELETE FROM queue WHERE username = ?', [username], function(err) {
            if (err) {
              return res.status(500).json({ error: err.message });
            }

            // Adjust positions of remaining users
            db.run(
              'UPDATE queue SET position = position - 1 WHERE position > ?',
              [currentPosition],
              function(err) {
                if (err) {
                  return res.status(500).json({ error: err.message });
                }

                getQueueState((state) => {
                  broadcastUpdate();
                  res.json({
                    message: 'User moved to break list',
                    data: state
                  });
                });
              }
            );
          });
        }
      );
    });
  });
});

// 4. RETURN FROM BREAK
app.post('/api/queue/return-from-break', (req, res) => {
  const { username } = req.body;

  if (!username || typeof username !== 'string') {
    return res.status(400).json({ error: 'Username is required' });
  }

  db.serialize(() => {
    // Get user's original position from break list
    db.get('SELECT id, original_position FROM break_list WHERE username = ?', [username], (err, breakUser) => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }

      if (!breakUser) {
        return res.status(404).json({ error: 'User not found in break list' });
      }

      const originalPosition = breakUser.original_position;

      // Check if original position was 1 (if so, move to end)
      if (originalPosition === 1) {
        // Get new end position
        db.get('SELECT COUNT(*) as count FROM queue', (err, row) => {
          if (err) {
            return res.status(500).json({ error: err.message });
          }

          const newPosition = (row?.count || 0) + 1;

          // Add back to queue at end
          db.run(
            'INSERT INTO queue (username, position) VALUES (?, ?)',
            [username, newPosition],
            function(err) {
              if (err) {
                return res.status(500).json({ error: err.message });
              }

              // Remove from break list
              db.run('DELETE FROM break_list WHERE username = ?', [username], function(err) {
                if (err) {
                  return res.status(500).json({ error: err.message });
                }

                getQueueState((state) => {
                  broadcastUpdate();
                  res.json({
                    message: 'User returned from break and moved to end of queue',
                    data: state
                  });
                });
              });
            }
          );
        });
      } else {
        // Add back at original position
        db.run(
          'INSERT INTO queue (username, position) VALUES (?, ?)',
          [username, originalPosition],
          function(err) {
            if (err) {
              return res.status(500).json({ error: err.message });
            }

            // Remove from break list
            db.run('DELETE FROM break_list WHERE username = ?', [username], function(err) {
              if (err) {
                return res.status(500).json({ error: err.message });
              }

              getQueueState((state) => {
                broadcastUpdate();
                res.json({
                  message: 'User returned from break',
                  data: state
                });
              });
            });
          }
        );
      }
    });
  });
});

// 5. GET QUEUE
app.get('/api/queue', (req, res) => {
  getQueueState((state) => {
    if (state.error) {
      return res.status(500).json(state);
    }
    res.json(state);
  });
});

// 6. REMOVE ENTRY
app.delete('/api/queue/:username', (req, res) => {
  const { username } = req.params;

  if (!username || typeof username !== 'string') {
    return res.status(400).json({ error: 'Username is required' });
  }

  db.serialize(() => {
    // Get user's position
    db.get('SELECT id, position FROM queue WHERE username = ?', [username], (err, user) => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }

      if (!user) {
        // Try removing from break list if not in main queue
        db.run('DELETE FROM break_list WHERE username = ?', [username], function(err) {
          if (err) {
            return res.status(500).json({ error: err.message });
          }

          if (this.changes === 0) {
            return res.status(404).json({ error: 'User not found in queue or break list' });
          }

          getQueueState((state) => {
            broadcastUpdate();
            res.json({
              message: 'User removed from break list',
              data: state
            });
          });
        });
        return;
      }

      const userPosition = user.position;

      // Remove from main queue
      db.run('DELETE FROM queue WHERE username = ?', [username], function(err) {
        if (err) {
          return res.status(500).json({ error: err.message });
        }

        // Adjust positions of remaining users
        db.run(
          'UPDATE queue SET position = position - 1 WHERE position > ?',
          [userPosition],
          function(err) {
            if (err) {
              return res.status(500).json({ error: err.message });
            }

            getQueueState((state) => {
              broadcastUpdate();
              res.json({
                message: 'User removed from queue',
                data: state
              });
            });
          }
        );
      });
    });
  });
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// Start server
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`WebSocket server is ready for connections`);
  console.log(`Health check: http://localhost:${PORT}/health`);
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('Shutting down server...');
  server.close(() => {
    db.close(() => {
      console.log('Database connection closed');
      process.exit(0);
    });
  });
});

module.exports = app;
