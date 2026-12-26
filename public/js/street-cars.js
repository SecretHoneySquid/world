// Car model facts shared by the browser and the server (no three.js): city-props.js parks cars facing
// the traffic of their lane, traffic.js drives them.

// Car models whose nose points to -Z once loaded (the others face +Z). From the vetting pass.
export const NOSE_BACK = new Set([
  'sf:ecc42a37c7e2409b9fd05665512843ce', // BMW E46
  'sf:aec912ed367b4aebacc8676922f42beb', // Tesla Model S
  'sf:6e95c7713c1c43b3b9b981d3ccfe5e32', // Ford Escort 1970
  'sf:ee2fd85ef1994c00b6de0e93a019901b', // Chevrolet Caprice wagon
  'sf:c14f271c9d414b8e8d25e7cec3bb44f5', // Station wagon
]);
