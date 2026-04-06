const { MongoGTFSManager } = require('./mongodb-examples');

// Trip Planner using only MongoDB
class TripPlanner {
  constructor() {
    this.mongoManager = new MongoGTFSManager();
  }

  async initialize() {
    await this.mongoManager.connect();
    console.log('Trip Planner initialized');
  }

  async shutdown() {
    await this.mongoManager.disconnect();
  }

  async findNearbyStops(lat, lon, radius = 500) {
    console.log(`Finding stops within ${radius}m of ${lat}, ${lon}`);
    const stops = await this.mongoManager.findNearbyStops(lat, lon, radius);
    return stops;
  }

  async getRoutesForStop(stopId) {
    console.log(`Finding routes that serve stop ${stopId}`);
    const routes = await this.mongoManager.getRoutesForStop(stopId);
    return routes;
  }

  async getNextArrivals(stopId, routeId = null, limit = 5) {
    console.log(`Finding next arrivals at stop ${stopId}${routeId ? ` for route ${routeId}` : ''}`);
    const arrivals = await this.mongoManager.getNextArrivals(stopId, routeId, limit);
    return arrivals;
  }

  async planTrip(fromLat, fromLon, toLat, toLon, maxWalkingDistance = 500) {
    console.log(`Planning trip from (${fromLat}, ${fromLon}) to (${toLat}, ${toLon})`);

    // Step 1: Find nearby stops for origin and destination
    const [originStops, destStops] = await Promise.all([
      this.findNearbyStops(fromLat, fromLon, maxWalkingDistance),
      this.findNearbyStops(toLat, toLon, maxWalkingDistance)
    ]);

    if (originStops.length === 0 || destStops.length === 0) {
      return { error: 'No transit stops found near origin or destination' };
    }

    console.log(`Found ${originStops.length} origin stops and ${destStops.length} destination stops`);

    // Step 2: Find possible routes between nearby stops
    const possibleTrips = [];

    for (const originStop of originStops.slice(0, 3)) { // Limit to top 3 closest stops
      for (const destStop of destStops.slice(0, 3)) {
        try {
          const trips = await this.mongoManager.findTripsBetweenStops(
            originStop.stop_id,
            destStop.stop_id
          );

          for (const trip of trips) {
            possibleTrips.push({
              origin_stop: originStop,
              dest_stop: destStop,
              trip: trip,
              total_distance: this.calculateDistance(
                originStop.location.coordinates[1], originStop.location.coordinates[0],
                destStop.location.coordinates[1], destStop.location.coordinates[0]
              )
            });
          }
        } catch (error) {
          console.log(`No direct trips between ${originStop.stop_id} and ${destStop.stop_id}`);
        }
      }
    }

    // Step 3: Get next arrivals for the best options
    const tripOptions = [];

    for (const tripOption of possibleTrips.slice(0, 5)) { // Top 5 options
      try {
        const nextArrivals = await this.getNextArrivals(
          tripOption.origin_stop.stop_id,
          tripOption.trip.route.route_id,
          3
        );

        if (nextArrivals.length > 0) {
          tripOptions.push({
            ...tripOption,
            next_arrivals: nextArrivals,
            estimated_walk_origin: this.calculateDistance(
              fromLat, fromLon,
              tripOption.origin_stop.location.coordinates[1],
              tripOption.origin_stop.location.coordinates[0]
            ),
            estimated_walk_dest: this.calculateDistance(
              toLat, toLon,
              tripOption.dest_stop.location.coordinates[1],
              tripOption.dest_stop.location.coordinates[0]
            )
          });
        }
      } catch (error) {
        console.log(`Error getting arrivals for trip option:`, error.message);
      }
    }

    // Step 4: Sort by earliest arrival and minimal walking
    tripOptions.sort((a, b) => {
      const aArrival = a.next_arrivals[0]?.arrival_seconds || Infinity;
      const bArrival = b.next_arrivals[0]?.arrival_seconds || Infinity;
      const aWalk = a.estimated_walk_origin + a.estimated_walk_dest;
      const bWalk = b.estimated_walk_origin + b.estimated_walk_dest;

      // Prefer earlier arrival, then less walking
      if (aArrival !== bArrival) return aArrival - bArrival;
      return aWalk - bWalk;
    });

    return {
      origin: { lat: fromLat, lon: fromLon },
      destination: { lat: toLat, lon: toLon },
      trip_options: tripOptions.slice(0, 3), // Return top 3 options
      total_options_found: tripOptions.length
    };
  }

  // Utility method to calculate distance between two points (Haversine formula)
  calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371e3; // Earth's radius in meters
    const φ1 = lat1 * Math.PI / 180;
    const φ2 = lat2 * Math.PI / 180;
    const Δφ = (lat2 - lat1) * Math.PI / 180;
    const Δλ = (lon2 - lon1) * Math.PI / 180;

    const a = Math.sin(Δφ/2) * Math.sin(Δφ/2) +
              Math.cos(φ1) * Math.cos(φ2) *
              Math.sin(Δλ/2) * Math.sin(Δλ/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

    return R * c; // Distance in meters
  }
}

// Web API wrapper for the trip planner
class TripPlannerAPI {
  constructor(planner) {
    this.planner = planner;
  }

  async handleNearbyStops(req, res) {
    try {
      const { lat, lon, radius = 500 } = req.query;
      const stops = await this.planner.findNearbyStops(
        parseFloat(lat), parseFloat(lon), parseInt(radius)
      );
      res.json({ success: true, data: stops });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  }

  async handlePlanTrip(req, res) {
    try {
      const { fromLat, fromLon, toLat, toLon, maxWalkingDistance = 500 } = req.query;
      const plan = await this.planner.planTrip(
        parseFloat(fromLat), parseFloat(fromLon),
        parseFloat(toLat), parseFloat(toLon),
        parseInt(maxWalkingDistance)
      );
      res.json({ success: true, data: plan });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  }

  async handleNextArrivals(req, res) {
    try {
      const { stopId, routeId, limit = 5 } = req.query;
      const arrivals = await this.planner.getNextArrivals(stopId, routeId, parseInt(limit));
      res.json({ success: true, data: arrivals });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  }
}

// Example usage and testing
async function demo() {
  const planner = new TripPlanner();

  try {
    await planner.initialize();

    console.log('\n=== TRIP PLANNER DEMO ===');

    // Example: Plan a trip
    const tripPlan = await planner.planTrip(
      40.7505, -73.9934,  // Times Square area
      40.7515, -73.9946,  // Nearby location
      1000  // 1km walking distance
    );

    console.log('Trip planning result:');
    console.log(JSON.stringify(tripPlan, null, 2));

  } catch (error) {
    console.error('Demo error:', error);
  } finally {
    await planner.shutdown();
    console.log('Demo completed');
  }
}

// Express.js API server example
function createAPIServer() {
  const express = require('express');
  const app = express();
  const planner = new TripPlanner();
  const api = new TripPlannerAPI(planner);

  app.use(express.json());

  app.get('/api/nearby-stops', api.handleNearbyStops.bind(api));
  app.get('/api/plan-trip', api.handlePlanTrip.bind(api));
  app.get('/api/next-arrivals', api.handleNextArrivals.bind(api));

  return { app, planner };
}

// Export for use in other modules
module.exports = {
  TripPlanner,
  TripPlannerAPI,
  createAPIServer
};

// Run demo if called directly
if (require.main === module) {
  demo();
}