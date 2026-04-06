const { MongoClient } = require('mongodb');
const fs = require('fs');
const path = require('path');

// MongoDB connection setup
const uri = 'mongodb://localhost:27017';
const dbName = 'gtfs_trip_planner';

class MongoGTFSManager {
  constructor() {
    this.client = null;
    this.db = null;
  }

  async connect() {
    this.client = new MongoClient(uri);
    await this.client.connect();
    this.db = this.client.db(dbName);
    console.log('Connected to MongoDB');
  }

  async disconnect() {
    if (this.client) {
      await this.client.close();
      console.log('Disconnected from MongoDB');
    }
  }

  // Data Ingestion Methods
  async ingestStops(stops) {
    console.log('Ingesting stops into MongoDB...');

    // Create geospatial index for location queries
    await this.db.collection('stops').createIndex({ location: '2dsphere' });

    // Transform data for MongoDB
    const mongoStops = stops.map(stop => ({
      stop_id: stop.stop_id,
      name: stop.stop_name,
      location: {
        type: 'Point',
        coordinates: [parseFloat(stop.stop_lon), parseFloat(stop.stop_lat)]
      },
      code: stop.stop_code || '',
      desc: stop.stop_desc || ''
    }));

    await this.db.collection('stops').insertMany(mongoStops);
    console.log(`Ingested ${stops.length} stops`);
  }

  async ingestRoutes(routes) {
    console.log('Ingesting routes into MongoDB...');

    const mongoRoutes = routes.map(route => ({
      route_id: route.route_id,
      short_name: route.route_short_name,
      long_name: route.route_long_name,
      type: parseInt(route.route_type),
      color: route.route_color || '',
      text_color: route.route_text_color || ''
    }));

    await this.db.collection('routes').insertMany(mongoRoutes);

    // Create indexes
    await this.db.collection('routes').createIndex({ type: 1 });
    await this.db.collection('routes').createIndex({ short_name: 1 });

    console.log(`Ingested ${routes.length} routes`);
  }

  async ingestTrips(trips) {
    console.log('Ingesting trips into MongoDB...');

    const mongoTrips = trips.map(trip => ({
      trip_id: trip.trip_id,
      route_id: trip.route_id,
      service_id: trip.service_id,
      headsign: trip.trip_headsign || '',
      direction: parseInt(trip.direction_id) || 0
    }));

    await this.db.collection('trips').insertMany(mongoTrips);

    // Create indexes for efficient queries
    await this.db.collection('trips').createIndex({ route_id: 1, service_id: 1 });
    await this.db.collection('trips').createIndex({ trip_id: 1 });

    console.log(`Ingested ${trips.length} trips`);
  }

  async ingestStopTimes(stopTimes) {
    console.log('Ingesting stop times into MongoDB...');

    const mongoStopTimes = stopTimes.map(st => ({
      trip_id: st.trip_id,
      stop_id: st.stop_id,
      sequence: parseInt(st.stop_sequence),
      arrival_time: st.arrival_time,
      departure_time: st.departure_time,
      // Convert time strings to seconds for easier querying
      arrival_seconds: this.timeToSeconds(st.arrival_time),
      departure_seconds: this.timeToSeconds(st.departure_time)
    }));

    await this.db.collection('stop_times').insertMany(mongoStopTimes);

    // Create indexes
    await this.db.collection('stop_times').createIndex({ trip_id: 1, stop_sequence: 1 });
    await this.db.collection('stop_times').createIndex({ stop_id: 1 });
    await this.db.collection('stop_times').createIndex({ arrival_seconds: 1 });

    console.log(`Ingested ${stopTimes.length} stop times`);
  }

  // Helper method to convert HH:MM:SS to seconds
  timeToSeconds(timeString) {
    const [hours, minutes, seconds] = timeString.split(':').map(Number);
    return hours * 3600 + minutes * 60 + seconds;
  }

  // Query Methods for Trip Planning
  async findNearbyStops(lat, lon, radiusMeters = 500) {
    console.log(`Finding stops within ${radiusMeters}m of ${lat}, ${lon}`);

    const query = {
      location: {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: [lon, lat]
          },
          $maxDistance: radiusMeters
        }
      }
    };

    const stops = await this.db.collection('stops')
      .find(query)
      .project({ _id: 0 })
      .toArray();

    return stops;
  }

  async getRoutesForStop(stopId) {
    console.log(`Finding routes that serve stop ${stopId}`);

    // Find all trips that serve this stop
    const tripIds = await this.db.collection('stop_times')
      .distinct('trip_id', { stop_id: stopId });

    // Get unique route IDs from those trips
    const routeIds = await this.db.collection('trips')
      .distinct('route_id', { trip_id: { $in: tripIds } });

    // Get route details
    const routes = await this.db.collection('routes')
      .find({ route_id: { $in: routeIds } })
      .project({ _id: 0 })
      .toArray();

    return routes;
  }

  async getNextArrivals(stopId, routeId = null, limit = 5) {
    console.log(`Finding next arrivals at stop ${stopId}${routeId ? ` for route ${routeId}` : ''}`);

    const now = new Date();
    const currentSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

    // Build aggregation pipeline
    const pipeline = [
      // Match stop times for the requested stop
      { $match: { stop_id: stopId } },

      // Join with trips collection
      {
        $lookup: {
          from: 'trips',
          localField: 'trip_id',
          foreignField: 'trip_id',
          as: 'trip'
        }
      },
      { $unwind: '$trip' },

      // Filter by route if specified
      ...(routeId ? [{ $match: { 'trip.route_id': routeId } }] : []),

      // Join with routes collection
      {
        $lookup: {
          from: 'routes',
          localField: 'trip.route_id',
          foreignField: 'route_id',
          as: 'route'
        }
      },
      { $unwind: '$route' },

      // Only include future arrivals
      { $match: { arrival_seconds: { $gte: currentSeconds } } },

      // Sort by arrival time
      { $sort: { arrival_seconds: 1 } },

      // Limit results
      { $limit: limit },

      // Project final result
      {
        $project: {
          _id: 0,
          trip_id: 1,
          route: 1,
          arrival_time: 1,
          arrival_seconds: 1
        }
      }
    ];

    const arrivals = await this.db.collection('stop_times').aggregate(pipeline).toArray();
    return arrivals;
  }

  async findTripsBetweenStops(fromStopId, toStopId, maxTransfers = 1) {
    console.log(`Finding trips from ${fromStopId} to ${toStopId}`);

    // Find direct trips (same trip serves both stops)
    const directTrips = await this.db.collection('stop_times').aggregate([
      // Match trips that serve both stops
      {
        $match: {
          stop_id: { $in: [fromStopId, toStopId] }
        }
      },
      // Group by trip_id and collect stop sequences
      {
        $group: {
          _id: '$trip_id',
          stops: {
            $push: {
              stop_id: '$stop_id',
              sequence: '$sequence'
            }
          }
        }
      },
      // Filter trips that have both stops with correct sequence
      {
        $match: {
          $and: [
            { 'stops.stop_id': fromStopId },
            { 'stops.stop_id': toStopId }
          ]
        }
      },
      // Check sequence order
      {
        $addFields: {
          from_sequence: {
            $arrayElemAt: [
              {
                $filter: {
                  input: '$stops',
                  cond: { $eq: ['$$this.stop_id', fromStopId] }
                }
              },
              0
            ]
          },
          to_sequence: {
            $arrayElemAt: [
              {
                $filter: {
                  input: '$stops',
                  cond: { $eq: ['$$this.stop_id', toStopId] }
                }
              },
              0
            ]
          }
        }
      },
      {
        $match: {
          $expr: { $lt: ['$from_sequence.sequence', '$to_sequence.sequence'] }
        }
      },
      // Join with trip and route data
      {
        $lookup: {
          from: 'trips',
          localField: '_id',
          foreignField: 'trip_id',
          as: 'trip'
        }
      },
      { $unwind: '$trip' },
      {
        $lookup: {
          from: 'routes',
          localField: 'trip.route_id',
          foreignField: 'route_id',
          as: 'route'
        }
      },
      { $unwind: '$route' },
      // Project final result
      {
        $project: {
          _id: 0,
          type: 'direct',
          trip_id: '$_id',
          route: 1,
          stops: { $subtract: ['$to_sequence.sequence', '$from_sequence.sequence'] }
        }
      }
    ]).toArray();

    return directTrips;
  }

  async getRouteDetails(routeId) {
    console.log(`Getting details for route ${routeId}`);

    // Get route info
    const route = await this.db.collection('routes')
      .findOne({ route_id: routeId }, { projection: { _id: 0 } });

    if (!route) return null;

    // Get a sample trip for this route to show stops
    const sampleTrip = await this.db.collection('trips')
      .findOne({ route_id: routeId });

    if (sampleTrip) {
      const stopTimes = await this.db.collection('stop_times')
        .aggregate([
          { $match: { trip_id: sampleTrip.trip_id } },
          { $sort: { sequence: 1 } },
          {
            $lookup: {
              from: 'stops',
              localField: 'stop_id',
              foreignField: 'stop_id',
              as: 'stop'
            }
          },
          { $unwind: '$stop' },
          {
            $project: {
              _id: 0,
              stop_id: 1,
              name: '$stop.name',
              arrival_time: 1,
              departure_time: 1,
              sequence: 1,
              location: '$stop.location'
            }
          }
        ])
        .toArray();

      return {
        ...route,
        stops: stopTimes
      };
    }

    return route;
  }

  // Utility Methods
  async clearAllData() {
    console.log('Clearing all GTFS data from MongoDB...');

    const collections = ['stops', 'routes', 'trips', 'stop_times'];
    for (const collection of collections) {
      await this.db.collection(collection).deleteMany({});
    }

    console.log('All data cleared');
  }

  async getStats() {
    const stats = {
      stops: await this.db.collection('stops').countDocuments(),
      routes: await this.db.collection('routes').countDocuments(),
      trips: await this.db.collection('trips').countDocuments(),
      stop_times: await this.db.collection('stop_times').countDocuments()
    };
    return stats;
  }

  // Benchmarking Methods
  async benchmarkQuery(queryName, queryFn, iterations = 100) {
    console.log(`Benchmarking ${queryName}...`);

    const startTime = Date.now();
    for (let i = 0; i < iterations; i++) {
      await queryFn();
    }
    const endTime = Date.now();

    const totalTime = endTime - startTime;
    const avgTime = totalTime / iterations;

    console.log(`${queryName}: ${iterations} iterations, ${totalTime}ms total, ${avgTime.toFixed(2)}ms average`);

    return { totalTime, avgTime, iterations };
  }
}

// Example usage and testing
async function demo() {
  const gtfs = new MongoGTFSManager();

  try {
    await gtfs.connect();

    // Clear existing data
    await gtfs.clearAllData();

    // Example data (normally parsed from GTFS CSV files)
    const sampleStops = [
      { stop_id: '1', stop_name: 'Main St & 1st Ave', stop_lat: '40.7505', stop_lon: '-73.9934' },
      { stop_id: '2', stop_name: 'Main St & 2nd Ave', stop_lat: '40.7510', stop_lon: '-73.9940' },
      { stop_id: '3', stop_name: 'Main St & 3rd Ave', stop_lat: '40.7515', stop_lon: '-73.9946' }
    ];

    const sampleRoutes = [
      { route_id: 'R1', route_short_name: '1', route_long_name: 'Broadway Local', route_type: '1' },
      { route_id: 'R2', route_short_name: '2', route_long_name: '7th Ave Express', route_type: '1' }
    ];

    const sampleTrips = [
      { trip_id: 'T1', route_id: 'R1', service_id: 'S1', trip_headsign: 'Uptown' },
      { trip_id: 'T2', route_id: 'R2', service_id: 'S1', trip_headsign: 'Downtown' }
    ];

    const sampleStopTimes = [
      { trip_id: 'T1', stop_id: '1', stop_sequence: 1, arrival_time: '08:00:00', departure_time: '08:00:30' },
      { trip_id: 'T1', stop_id: '2', stop_sequence: 2, arrival_time: '08:05:00', departure_time: '08:05:30' },
      { trip_id: 'T1', stop_id: '3', stop_sequence: 3, arrival_time: '08:10:00', departure_time: '08:10:30' },
      { trip_id: 'T2', stop_id: '1', stop_sequence: 1, arrival_time: '08:15:00', departure_time: '08:15:30' },
      { trip_id: 'T2', stop_id: '3', stop_sequence: 2, arrival_time: '08:25:00', departure_time: '08:25:30' }
    ];

    // Ingest data
    await gtfs.ingestStops(sampleStops);
    await gtfs.ingestRoutes(sampleRoutes);
    await gtfs.ingestTrips(sampleTrips);
    await gtfs.ingestStopTimes(sampleStopTimes);

    // Demo queries
    console.log('\n=== DEMO QUERIES ===');

    // Find nearby stops
    const nearby = await gtfs.findNearbyStops(40.7510, -73.9940, 1000);
    console.log('Nearby stops:', nearby);

    // Get routes for a stop
    const routes = await gtfs.getRoutesForStop('1');
    console.log('Routes for stop 1:', routes);

    // Get next arrivals
    const arrivals = await gtfs.getNextArrivals('1', null, 3);
    console.log('Next arrivals at stop 1:', arrivals);

    // Find trips between stops
    const trips = await gtfs.findTripsBetweenStops('1', '3');
    console.log('Trips from stop 1 to 3:', trips);

    // Get route details
    const routeDetails = await gtfs.getRouteDetails('R1');
    console.log('Route R1 details:', routeDetails);

    // Get stats
    const stats = await gtfs.getStats();
    console.log('Database stats:', stats);

    // Benchmarking example
    console.log('\n=== BENCHMARKING ===');
    await gtfs.benchmarkQuery(
      'Nearby stops query',
      () => gtfs.findNearbyStops(40.7510, -73.9940, 1000),
      50
    );

    await gtfs.benchmarkQuery(
      'Next arrivals query',
      () => gtfs.getNextArrivals('1', null, 3),
      50
    );

  } catch (error) {
    console.error('Error:', error);
  } finally {
    await gtfs.disconnect();
  }
}

// Export for use in other modules
module.exports = { MongoGTFSManager };

// Run demo if called directly
if (require.main === module) {
  demo();
}</content >
  <parameter name="filePath">/home/layion/projects/redis_trip/redis-examples.js